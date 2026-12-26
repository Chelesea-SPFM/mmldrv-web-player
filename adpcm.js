// ADPCM-A / ADPCM-B conversion and decoding for YM2610 (v30) —
// a port of the genuine driver's converter (mmldrv2src util/
// adpcm.cpp, class Adpcm), which MdlDrvYM2610 runs over every P
// sample at load: bank 1 -> ADPCM-A at 18500 Hz, bank 0 ->
// ADPCM-B at 32000 Hz (dHiRate is fixed to 1 in sounddata.cpp),
// both padded to a multiple of 512 samples (dPadSize 256).
// The genuine conversion works on the raw WAV (16-bit linear PCM
// only — anything else is rejected and the sample stays silent),
// so the entry point here takes the decoded sample record and
// rejects non-16-bit sources the same way. All arithmetic mirrors
// the C++ (truncating divisions, int16 clamps).

const STEP_SIZE = [
  16, 17, 19, 21, 23, 25, 28, 31, 34, 37,
  41, 45, 50, 55, 60, 66, 73, 80, 88, 97,
  107, 118, 130, 143, 157, 173, 190, 209, 230, 253,
  279, 307, 337, 371, 408, 449, 494, 544, 598, 658,
  724, 796, 876, 963, 1060, 1166, 1282, 1411, 1552,
];
const STEP_ADJ = [-1, -1, -1, -1, 2, 5, 7, 9, -1, -1, -1, -1, 2, 5, 7, 9];
// jedi_table[step * 16 + nib] = ±(2*(nib&7)+1) * step_size[step] / 8
const JEDI = new Int32Array(49 * 16);
for (let step = 0; step < 49; step++)
  for (let nib = 0; nib < 16; nib++) {
    const v = Math.trunc((2 * (nib & 0x07) + 1) * STEP_SIZE[step] / 8);
    JEDI[step * 16 + nib] = (nib & 0x08) ? -v : v;
  }

// Shared ADPCM-A decode step (ADPCM_A_Decode): a 12-bit
// accumulator with the source's sign-extension fixup, and a step
// index tracked in 1/16 units.
function aDecodeStep(st, code) {
  st.acc += JEDI[st.decstep + code];
  if ((st.acc & ~0x7ff) !== 0) st.acc |= ~0xfff;
  else st.acc &= 0xfff;
  st.decstep += STEP_ADJ[code & 7] * 16;
  if (st.decstep < 0) st.decstep = 0;
  if (st.decstep > 48 * 16) st.decstep = 48 * 16;
  return st.acc;
}

// Decode ADPCM-A bytes to int16 samples (12-bit values << 4),
// high nibble first — the playback form of the chip's output.
export function decodeA(bytes) {
  const out = new Int16Array(bytes.length * 2);
  const st = { acc: 0, decstep: 0 };
  for (let i = 0; i < bytes.length; i++) {
    out[i * 2] = aDecodeStep(st, (bytes[i] >> 4) & 0xF) << 4;
    out[i * 2 + 1] = aDecodeStep(st, bytes[i] & 0xF) << 4;
  }
  return out;
}

// Encode int16 PCM to ADPCM-A (encodeA / encodeASample): the
// encoder runs the decoder internally to track the prediction.
export function encodeA(pcm) {
  const out = new Uint8Array(Math.ceil(pcm.length / 2));
  const st = { acc: 0, decstep: 0 };
  let prevsample = 0, previndex = 0;
  const encodeSample = (s12) => {
    let predsample = prevsample;
    let index = previndex;
    const step = STEP_SIZE[index];
    let diff = s12 - predsample;
    let code;
    if (diff >= 0) code = 0;
    else { code = 8; diff = -diff; }
    let tempstep = step;
    if (diff >= tempstep) { code |= 4; diff -= tempstep; }
    tempstep >>= 1;
    if (diff >= tempstep) { code |= 2; diff -= tempstep; }
    tempstep >>= 1;
    if (diff >= tempstep) code |= 1;
    predsample = aDecodeStep(st, code);
    index += STEP_ADJ[code];
    if (index < 0) index = 0;
    if (index > 48) index = 48;
    prevsample = predsample;
    previndex = index;
    return code;
  };
  for (let i = 0; i < pcm.length; i += 2) {
    const hi = encodeSample(pcm[i] >> 4);
    const lo = i + 1 < pcm.length ? encodeSample(pcm[i + 1] >> 4) : 0;
    out[i / 2] = (hi << 4) | lo;
  }
  return out;
}

const DELTA_TABLE = [57, 57, 57, 57, 77, 102, 128, 153, 57, 57, 57, 57, 77, 102, 128, 153];

// Encode int16 PCM to ADPCM-B (the active encode() in adpcm.cpp:
// t = min(7, (|dn| << 2) / stepSize)).
export function encodeB(pcm) {
  const out = new Uint8Array(Math.ceil(pcm.length / 2));
  let xn = 0, stepSize = 127, pack = 0;
  for (let i = 0; i < pcm.length; i++) {
    const dn = pcm[i] - xn;
    const mag = dn < 0 ? -dn : dn;
    let t = Math.trunc((mag << 2) / stepSize);
    if (t > 7) t = 7;
    let code = t;
    const dq = ((t * 2 + 1) * stepSize) >> 3;
    if (dn < 0) { code |= 0x8; xn -= dq; } else xn += dq;
    if (xn > 32767) xn = 32767;
    else if (xn < -32768) xn = -32768;
    stepSize = (DELTA_TABLE[code] * stepSize) >> 6;
    if (stepSize < 127) stepSize = 127;
    else if (stepSize > 24576) stepSize = 24576;
    if ((i & 1) === 0) pack = code << 4;
    else { pack |= code; out[(i - 1) / 2] = pack; }
  }
  if ((pcm.length & 1) !== 0) out[(pcm.length - 1) / 2] = pack;
  return out;
}

// Decode ADPCM-B bytes to int16 samples: the reconstruction the
// encoder tracks (the YM2610 hardware decode of the same format).
export function decodeB(bytes, sampleCount) {
  const n = sampleCount ?? bytes.length * 2;
  const out = new Int16Array(n);
  let xn = 0, stepSize = 127;
  for (let i = 0; i < n; i++) {
    const byte = bytes[i >> 1];
    const code = (i & 1) === 0 ? (byte >> 4) & 0xF : byte & 0xF;
    const dq = ((code & 7) * 2 + 1) * stepSize >> 3;
    if (code & 0x8) xn -= dq; else xn += dq;
    if (xn > 32767) xn = 32767;
    else if (xn < -32768) xn = -32768;
    stepSize = (DELTA_TABLE[code] * stepSize) >> 6;
    if (stepSize < 127) stepSize = 127;
    else if (stepSize > 24576) stepSize = 24576;
    out[i] = xn;
  }
  return out;
}

// resampling() port: box-average resample of mono int16 data to
// dstRate, in a buffer padded up to a multiple of padMultiple
// samples. The two passes (count, then fill) are kept separate
// because the genuine count can exceed the fill by one slot (left
// zero) when the final partial average completes an emission.
export function resampleToRate(mono, srcRate, dstRate, padMultiple = 512) {
  let count;
  if (dstRate === srcRate) {
    count = mono.length;
  } else {
    count = 0;
    let diff = 0;
    for (let i = 0; i < mono.length; i++) {
      diff += dstRate;
      while (diff >= srcRate) { count++; diff -= srcRate; }
    }
    if (diff > 0) count++;
  }
  let bufSize = count;
  if (bufSize % padMultiple > 0) bufSize += padMultiple - (bufSize % padMultiple);
  const out = new Int16Array(bufSize);
  if (dstRate === srcRate) {
    out.set(mono);
  } else {
    let diff = 0, acc = 0, cnt = 0, w = 0;
    for (let i = 0; i < mono.length; i++) {
      acc += mono[i];
      cnt++;
      diff += dstRate;
      let updated = false;
      while (diff >= srcRate) {
        out[w++] = Math.trunc(acc / cnt);
        diff -= srcRate;
        updated = true;
      }
      if (updated) { acc = 0; cnt = 0; }
    }
    if (cnt > 0) out[w++] = Math.trunc(acc / cnt);
  }
  return out;
}

// Full load-time conversion of one decoded sample, as
// MdlDrvYM2610::setPcmData does: mono mix ((L+R)/2 truncating for
// stereo), resample, encode. Returns { bytes, rate, samples } or
// null when the genuine converter would reject the file
// (non-16-bit, or channel count other than 1/2).
export function convertSampleForAdpcm(sample, targetRate) {
  if (!sample || sample.bits !== 16) return null;
  const chs = sample.chs ?? ((sample.ch1 && sample.ch1 !== sample.ch0) ? 2 : 1);
  if (chs !== 1 && chs !== 2) return null;
  const frames = sample.ch0.length;
  const cv = (f) => Math.max(-32768, Math.min(32767, Math.round(f * 32768)));
  const mono = new Int16Array(frames);
  if (chs === 2) {
    for (let i = 0; i < frames; i++)
      mono[i] = Math.trunc((cv(sample.ch0[i]) + cv((sample.ch1 || sample.ch0)[i])) / 2);
  } else {
    for (let i = 0; i < frames; i++) mono[i] = cv(sample.ch0[i]);
  }
  const pcm = resampleToRate(mono, sample.rate, targetRate, 512);
  const bytes = targetRate === 18500 ? encodeA(pcm) : encodeB(pcm);
  return { bytes, rate: targetRate, samples: pcm.length };
}
