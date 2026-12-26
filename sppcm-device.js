// SPPCM virtual device — a faithful port of the SCCI2 virtual
// SPPCM emulation supplied by the user on 2026-12-26
// (sppcm.zip: sppcm.cpp / sppcm.h, class `sppcm`). Full analysis:
// docs/SPPCM_DEVICE.md.
//
// What this is: the device the genuine SPPCM driver
// (mdldrvSPPCM.cpp) talks to through registers. Before v30 the
// player rendered SPPCM modules with the SPW voice model
// (Catmull-Rom resampling, float gains); from v30 an SPPCM-typed
// module renders through THIS device instead, so register-level
// behaviour — box-average resampling, integer volume arithmetic,
// the synthesize-bit mask, mode-1 quantization and the EF
// delay/feedback network — matches the supplied source. SPW-typed
// modules are untouched and keep the verified voice model.
//
// Device clock: SPPCM_PCM_FREQ is defined in the SCCI2 header
// SoundInterfaceSPPCM.h, which was not part of the supplied zip.
// Every frame computation in the device uses SPPCM_PCM_FRAME = 50
// samples as one millisecond (effect times are ms x 50, the
// feedback time register is ms x SPPCM_PCM_FRAME), and the
// fmgenmodule replay this project mirrors runs its PCM at
// 50000 Hz — so the device rate is 50000 Hz. The worklet pulls
// host-rate output from the device through linear interpolation
// (the SCCI host performs the equivalent rate conversion outside
// the device; the interpolation choice is ours and documented).
//
// Integer semantics mirror C++: divisions truncate toward zero,
// frame/effect accumulations wrap in int32 (Int32Array storage).

export const SPPCM_FREQ = 50000;
export const SPPCM_FRAME = 50;
const CH_MAX = 24;
const EFFECT_BUFF = SPPCM_FRAME * 1000; // 50000 samples per channel

// m_sEffectPat[4][6]: { delay samples, fact L, fact R }.
const EFFECT_PAT = [
  [[2500, 22, 22], [3500, 16, 16], [7500, 14, 14], [13500, 12, 12], [20000, 22, 22], [35000, 16, 16]],
  [[1250, 50, 50], [2500, 45, 45], [3750, 40, 40], [5000, 35, 35], [6250, 30, 30], [7500, 25, 25]],
  [[500, 64, 32], [1500, 32, 64], [2500, 48, 32], [3500, 24, 48], [4500, 48, 24], [5500, 24, 16]],
  [[2500, 22, 11], [3500, 8, 16], [7500, 14, 28], [13500, 6, 12], [20000, 22, 28], [35000, 18, 16]],
];

const idiv = (a, b) => Math.trunc(a / b);

// Generated noise tables for SPPCM modes 3/4/5
// (MdlDrvSPPCM::initialize): the driver registers these as the
// channel's sample data (stereo, 16-bit, loop position 0). The
// LFSR generators are ported literally; values are int16.
export const SPPCM_NOISE_SIZES = { 3: 131071, 4: 32767, 5: 93 };
let noiseCache = null;
export function sppcmNoiseSample(mode) {
  if (!noiseCache) {
    noiseCache = {};
    const toStereo = (mono) => {
      const out = new Int16Array(mono.length * 2);
      for (let i = 0; i < mono.length; i++) { out[i * 2] = mono[i]; out[i * 2 + 1] = mono[i]; }
      return out;
    };
    { // SSG noise: 17-bit LFSR, value = seed >> 1 as int16
      const n = SPPCM_NOISE_SIZES[3];
      const mono = new Int16Array(n);
      let seed = 0x05555;
      for (let i = 0; i < n; i++) {
        seed <<= 1;
        seed |= ((seed >> 16) & 0x1) ^ ((seed >> 13) & 0x1) ^ 1;
        seed &= 0x1ffff;
        mono[i] = (seed >> 1) << 16 >> 16;
      }
      noiseCache[3] = toStereo(mono);
    }
    for (const [modeKey, shift] of [[4, 1], [5, 6]]) { // FC long / short noise
      const n = SPPCM_NOISE_SIZES[modeKey];
      const mono = new Int16Array(n);
      let seed = 0x8000;
      for (let i = 0; i < n; i++) {
        seed >>= 1;
        seed |= ((seed ^ (seed >> shift)) & 1) << 15;
        mono[i] = (seed & 1) ? -32768 : 0;
      }
      noiseCache[modeKey] = toStereo(mono);
    }
  }
  const data = noiseCache[mode];
  if (!data) return null;
  return { data, frames: SPPCM_NOISE_SIZES[mode], bits: 16, chs: 2 };
}

function newChannel() {
  return {
    keyOn: false, keyTrg: false,
    volL: 0, volR: 0,
    data: null, // Int16Array: mono frames, or interleaved L/R when chs === 2
    pos: 0, endPos: 0, loopPos: 0,
    synthMask: -1, // 0xffffffff
    bits: 0, chs: 0,
    reSample: 0, playSample: 0, mode: 0,
    diff: 0, reSampleDiff: 0,
    effectFact: 0, effectKind: 0, feedbackFact: 0, feedbackTime: 0,
    efL: null, efR: null, // lazily allocated Int32Array(EFFECT_BUFF)
  };
}

export class SPPCMDevice {
  constructor() {
    this.sampleRate = 44100; // host rate, set by the worklet
    this.ch = Array.from({ length: CH_MAX }, newChannel);
    this.effectBuffPos = 0;
    this.frameL = new Int32Array(SPPCM_FRAME);
    this.frameR = new Int32Array(SPPCM_FRAME);
    // Rendered-but-unconsumed device-rate samples (float, /32768).
    this.qL = [];
    this.qR = [];
    this.qHead = 0; // integer index of the oldest queued sample
    this.qPos = 0;  // fractional read position, in device samples
  }

  // Power-on state (worklet 'play' restarts the device).
  reset() {
    for (const c of this.ch) {
      const keep = { data: c.data };
      Object.assign(c, newChannel(), keep);
    }
    this.effectBuffPos = 0;
    this.qL.length = 0;
    this.qR.length = 0;
    this.qHead = 0;
    this.qPos = 0;
  }

  // ---- register interface (setRegister port) ----
  // addr = ch * 16 + reg. Register 0x03 (sample pointer) carries a
  // host object in our port: use setSampleData() for it.
  setRegister(addr, data) {
    if (addr >= 0x180 && addr !== 0x1ff) return;
    if (addr === 0x1ff) return; // PCM callback registration: no host callback
    const chNo = addr >> 4;
    if (chNo >= CH_MAX) return;
    const c = this.ch[chNo];
    switch (addr & 0x0f) {
      case 0x00: // KeyOn/Off: 1 = trigger (applied at the next frame)
        if (data === 1) { c.keyOn = false; c.keyTrg = true; }
        else { c.keyOn = false; c.keyTrg = false; }
        break;
      case 0x01: c.volL = data | 0; break;
      case 0x02: c.volR = data | 0; break;
      case 0x03: // sample pointer: data handled by setSampleData
        c.pos = 0; c.keyOn = false; c.keyTrg = false;
        break;
      case 0x04: c.endPos = data | 0; break;
      case 0x05: c.loopPos = data | 0; break;
      case 0x06: c.synthMask = data | 0; break;
      case 0x07: c.bits = data & 0xff; break;
      case 0x08: c.chs = data | 0; break;
      case 0x09: c.reSample = data | 0; break;
      case 0x0a: c.playSample = data | 0; break;
      case 0x0b: c.mode = data | 0; break;
      case 0x0c: c.effectFact = data | 0; break;
      // The genuine code indexes m_sEffectPat[kind] unchecked;
      // kinds outside 0..3 would read out of bounds. Clamp to the
      // table (the MML EF pattern field is the only source).
      case 0x0d: c.effectKind = Math.min(3, Math.max(0, data | 0)); break;
      case 0x0e: c.feedbackFact = data | 0; break;
      case 0x0f: c.feedbackTime = data | 0; break;
    }
  }

  // Register 0x03 with the sample payload attached.
  // sample: { data: Int16Array, frames, bits, chs } | null
  setSampleData(chNo, sample) {
    if (chNo < 0 || chNo >= CH_MAX) return;
    const c = this.ch[chNo];
    c.data = sample ? sample.data : null;
    c.pos = 0;
    c.keyOn = false;
    c.keyTrg = false;
  }

  // EF command (mdldrvSPPCM::setEffect register order).
  setEffect(chNo, fact, kind, fbFact, fbTime) {
    const base = chNo * 16;
    this.setRegister(base + 0x0c, fact);
    this.setRegister(base + 0x0d, kind);
    this.setRegister(base + 0x0e, fbFact);
    this.setRegister(base + 0x0f, fbTime);
  }

  _getSample(c, acc) {
    // getSample port: accumulates into acc [l, r]; 16-bit only.
    // (One safety deviation: reads past the end of the host array
    // clamp to its last sample. The genuine device reads raw
    // memory — the driver's noise tables are registered with a
    // per-channel pointer offset into a shared table, so the last
    // channels nominally read a few samples past the table into
    // adjacent memory whose contents are not defined by the
    // source. The clamp affects at most 23 samples of a
    // 131071-sample noise loop.)
    if (!c.data) return;
    if (c.endPos === 0) return;
    if (c.bits === 16) {
      if (c.chs === 2) {
        const i = Math.min(c.pos * 2, c.data.length - 2);
        acc[0] += c.data[i];
        acc[1] += c.data[i + 1];
      } else {
        const v = c.data[Math.min(c.pos, c.data.length - 1)];
        acc[0] += v;
        acc[1] += v;
      }
    }
  }

  _ensureEffect(c) {
    if (!c.efL) {
      c.efL = new Int32Array(EFFECT_BUFF);
      c.efR = new Int32Array(EFFECT_BUFF);
    }
  }

  _setEffectTrack(c, dPos, iL, iR) {
    if (c.effectFact > 0) {
      this._ensureEffect(c);
      const pat = EFFECT_PAT[c.effectKind];
      for (let k = 0; k < 6; k++) {
        const pos = (this.effectBuffPos + dPos + pat[k][0]) % EFFECT_BUFF;
        c.efL[pos] += idiv(idiv(iL * pat[k][1] * c.effectFact, 127), 127);
        c.efR[pos] += idiv(idiv(iR * pat[k][2] * c.effectFact, 127), 127);
      }
    }
    if (c.feedbackFact > 0) {
      this._ensureEffect(c);
      const pos = (this.effectBuffPos + dPos + c.feedbackTime * SPPCM_FRAME) % EFFECT_BUFF;
      const src = this.effectBuffPos + dPos; // < EFFECT_BUFF: buffPos is a multiple of FRAME
      c.efL[pos] += idiv((iL + c.efL[src]) * c.feedbackFact, 127);
      c.efR[pos] += idiv((iR + c.efR[src]) * c.feedbackFact, 127);
    }
  }

  _mixEffectTrack() {
    for (let chNo = 0; chNo < CH_MAX; chNo++) {
      const c = this.ch[chNo];
      if (c.efL) {
        // Clear the window mixed by the previous call.
        const start = (this.effectBuffPos + EFFECT_BUFF - SPPCM_FRAME) % EFFECT_BUFF;
        c.efL.fill(0, start, start + SPPCM_FRAME);
        c.efR.fill(0, start, start + SPPCM_FRAME);
      }
      if (c.effectFact === 0 && c.feedbackFact === 0) continue;
      if (!c.efL) continue;
      for (let dCnt = 0; dCnt < SPPCM_FRAME; dCnt++) {
        this.frameL[dCnt] += c.efL[this.effectBuffPos + dCnt];
        this.frameR[dCnt] += c.efR[this.effectBuffPos + dCnt];
      }
    }
    this.effectBuffPos = (this.effectBuffPos + SPPCM_FRAME) % EFFECT_BUFF;
  }

  // One device frame (50 samples at SPPCM_FREQ): pcmSynthesis port.
  _renderFrame() {
    const bufL = this.frameL, bufR = this.frameR;
    bufL.fill(0);
    bufR.fill(0);
    for (let chNo = 0; chNo < CH_MAX; chNo++) {
      const c = this.ch[chNo];
      if (c.keyTrg) {
        c.keyTrg = false;
        c.keyOn = true;
        c.diff = 0;
        c.pos = 0;
        c.reSampleDiff = 0;
      }
      let iPcmL = 0, iPcmR = 0;
      for (let dCnt = 0; dCnt < SPPCM_FRAME; dCnt++) {
        if (c.keyOn && c.data) {
          iPcmL = 0;
          iPcmR = 0;
          const acc = [0, 0];
          this._getSample(c, acc);
          iPcmL = acc[0]; iPcmR = acc[1];
          let cnt = 1;
          if (c.reSample === 0) {
            c.diff += c.playSample;
            while (c.diff >= SPPCM_FREQ && c.keyOn) {
              this._getSample(c, acc);
              iPcmL = acc[0]; iPcmR = acc[1];
              cnt++;
              c.pos++;
              if (c.pos >= c.endPos) {
                if (c.loopPos !== c.endPos) {
                  c.pos = c.loopPos;
                } else {
                  c.pos = 0;
                  c.keyOn = false;
                  break;
                }
              }
              c.diff -= SPPCM_FREQ;
              if (!c.keyOn) break;
            }
          } else {
            c.reSampleDiff += c.reSample;
            while (c.reSampleDiff >= SPPCM_FREQ && c.keyOn) {
              c.reSampleDiff -= SPPCM_FREQ;
              c.diff += c.playSample;
              while (c.diff >= c.reSample && c.keyOn) {
                this._getSample(c, acc);
                iPcmL = acc[0]; iPcmR = acc[1];
                cnt++;
                c.pos++;
                if (c.pos >= c.endPos) {
                  if (c.loopPos !== c.endPos) {
                    c.pos = c.loopPos;
                  } else {
                    c.pos = 0;
                    c.keyOn = false;
                    break;
                  }
                }
                c.diff -= c.reSample;
                if (!c.keyOn) break;
              }
            }
          }
          iPcmL = idiv(iPcmL, cnt);
          iPcmR = idiv(iPcmR, cnt);
          if (c.mode === 0) {
            iPcmL = idiv(iPcmL * c.volL, 127);
            iPcmR = idiv(iPcmR * c.volR, 127);
          } else {
            iPcmL = (idiv(iPcmL * c.volL, 127) & 0xfffff800) + 128;
            iPcmR = (idiv(iPcmR * c.volR, 127) & 0xfffff800) + 128;
          }
          iPcmL &= c.synthMask;
          iPcmR &= c.synthMask;
          bufL[dCnt] += idiv(iPcmL, 2);
          bufR[dCnt] += idiv(iPcmR, 2);
          if (!c.keyOn) break;
        }
        this._setEffectTrack(c, dCnt, idiv(iPcmL, 2), idiv(iPcmR, 2));
      }
    }
    this._mixEffectTrack();
    for (let i = 0; i < SPPCM_FRAME; i++) {
      this.qL.push(bufL[i] / 32768);
      this.qR.push(bufR[i] / 32768);
    }
  }

  // Host-rate pull: linear interpolation over the device-rate
  // queue (see the header note on rate conversion).
  render(outL, outR, frames) {
    const step = SPPCM_FREQ / (this.sampleRate || 44100);
    for (let i = 0; i < frames; i++) {
      while (this.qL.length - this.qHead <= Math.floor(this.qPos) + 1) {
        this._renderFrame();
      }
      const idx = this.qHead + Math.floor(this.qPos);
      const frac = this.qPos - Math.floor(this.qPos);
      const l0 = this.qL[idx], l1 = this.qL[idx + 1] ?? l0;
      const r0 = this.qR[idx], r1 = this.qR[idx + 1] ?? r0;
      outL[i] += l0 + (l1 - l0) * frac;
      outR[i] += r0 + (r1 - r0) * frac;
      this.qPos += step;
    }
    // Drop the consumed prefix so the queue stays small.
    const drop = Math.floor(this.qPos);
    if (drop > 0) {
      this.qPos -= drop;
      this.qHead += drop;
      if (this.qHead > 8192) {
        this.qL.splice(0, this.qHead);
        this.qR.splice(0, this.qHead);
        this.qHead = 0;
      }
    }
  }
}
