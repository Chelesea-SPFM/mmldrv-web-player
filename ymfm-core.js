// ymfm (WASM) core adapters for WEB版MMLDRV (iteration 2).
// Implements the same write/render interface as src/engine/fm-core.js so
// drivers and the worklet can swap cores without changes:
//   write(addr, data), render(outL, outR, frames), setVib(...),
//   and for YM2608 a .ssg object with setSoftEnv/setChannelMode.
//
// YM2608 strategy: FM registers (>= 0x10, incl. 0x28 key) go to the ymfm
// chip; SSG registers (0x00-0x0D) go to the existing JS SSGCore, because
// the driver's software-envelope (E command) is a sidecar the hardware
// SSG (and therefore ymfm's SSG) does not implement. This keeps SSG
// behaviour identical to iteration 1 while FM becomes ymfm-accurate.
//
// KEY-OFF CLOCKING (HYDDRA diagnosis fix, see WORKLOG):
// ymfm latches key on/off into m_keyon_live and only acts on the
// *edge* when the chip is clocked (fm_operator::prepare /
// clock_keystate). If a key-off write and the next note's key-on write
// are applied with no chip clock in between -- which is exactly what
// happens for back-to-back MML notes (gate == duration, key-off and
// key-on carry the same tick) in any batched renderer -- the two writes
// collapse into "no change" and the new note NEVER re-attacks: it
// keeps playing at the previous note's decayed envelope level. This
// made HYDDRA's YM2151 parts alternate loud/silent note by note.
// Fix: after a key-off write, before forwarding any further write,
// generate exactly 1 sample (queued and emitted at the head of the
// next render() call, so the caller's sample count / timeline does
// not drift). render() itself also clocks the chip, so it clears the
// pending flag.
//
// ymfm: Copyright (c) 2021 Aaron Giles, BSD 3-Clause (see
// third_party/ymfm/LICENSE). Built from the official source by this
// project with Emscripten (src/wasm/ymfm_wrapper.cpp).
import { SSGCore } from './fm-core.js?v=v30';
import { midiToKCKF } from './ym2151.js?v=v30';
import { freqToFnum } from './ym2608.js?v=v30';
// The Emscripten glue is pulled in by STATIC import: AudioWorklet-
// GlobalScope forbids import() (dynamic import), which the previous
// loadYmfm() relied on -- in a real browser the ymfm core failed to
// load inside the worklet and playback fell back to the JS
// approximation core (2026-12-22, found by live-site testing; the
// Node verification harness cannot detect this because import()
// and fetch() exist there).
import ymfmFactory from './ymfm.js?v=v30';

// PITCH LFO (vib sidecar) support, round-2 diagnosis:
// The MML L1 command (pitch LFO) is a driver-level effect: the JS core
// implements it internally, but ymfm/fmgen have no such input, and the
// adapters previously just counted and dropped every setVib() call --
// so ALL vibrato disappeared from the ymfm renders (HYDDRA uses L1 on
// its main FM parts, VALKEN too). The adapters now track each channel's
// base pitch registers and rewrite them with an LFO offset every
// VIB_CHUNK samples during render, replicating the JS core's vibrato
// model (delay, then rise-ramp -- 0/full depth in all songs here --, sine at rateHz, depth in semitones).
const VIB_CHUNK = 256;
const KC_CODE_TO_SEMI = [1, 2, 3, 4, 4, 5, 6, 7, 7, 8, 9, 10, 10, 11, 12, 13]; // inverse of driver KC table
class VibState {
  constructor() { this.ch = []; } // per channel: {depthSt, rateHz, t, lastOff} | null
  set(ch, depthSt, rateHz, delaySec, riseSec = 0) {
    if (!depthSt || !rateHz) return false; // caller restores base pitch
    this.ch[ch] = { depthSt, rateHz, riseSec, t: -(delaySec || 0), lastOff: 0 };
    return true;
  }
  clear(ch) { const had = !!this.ch[ch]; this.ch[ch] = null; return had; }
  // Advance all active LFOs; returns list of [ch, offsetSt] needing a pitch rewrite.
  advance(sec) {
    const out = [];
    for (let ch = 0; ch < this.ch.length; ch++) {
      const v = this.ch[ch];
      if (!v) continue;
      v.t += sec;
      if (v.t < 0) continue;
      const fade = v.riseSec > 0 ? Math.min(1, v.t / v.riseSec) : 1; // rise param; 0 in all songs (old fixed 0.3 s fade removed, docs/SRC_TRUTH.md)
      const off = v.depthSt * Math.sin(2 * Math.PI * v.rateHz * v.t) * fade;
      if (Math.abs(off - v.lastOff) > 1 / 128) { v.lastOff = off; out.push([ch, off]); }
    }
    return out;
  }
}

// WASM instantiation for the worklet (2026-12-22 fix): the worklet
// scope has no fetch/XMLHttpRequest either, and this glue build
// ignores Module.wasmBinary entirely (it always calls
// instantiateAsync(void 0, file), i.e. it would fetch the .wasm).
// The only fetch-free path is the glue's instantiateWasm hook: the
// WASM bytes are fetched on the MAIN thread (src/app.js) and reach
// the worklet inside the init message (worklet.js passes
// d.wasmBinary here). Instantiation failures reject loadYmfm via
// the race below so the worklet's fallback chain still works.
// Without bytes (offline Node tools) the glue's own loader runs
// exactly as before.
function glueArgs(wasmBinary, fail) {
  if (!wasmBinary) return {};
  return {
    instantiateWasm(imports, successCallback) {
      WebAssembly.instantiate(wasmBinary, imports).then(
        ({ instance, module }) => successCallback(instance, module),
        (e) => fail(e));
      return {}; // asynchronous instantiation
    },
  };
}

export async function loadYmfm(wasmBinary) {
  let fail;
  const failed = new Promise((_, rej) => { fail = rej; });
  const mod = await Promise.race([ymfmFactory(glueArgs(wasmBinary, fail)), failed]);
  mod._fn = {
    c2151: mod.cwrap('ym2151_create', 'number', ['number']),
    d2151: mod.cwrap('ym2151_destroy', null, ['number']),
    w2151: mod.cwrap('ym2151_write', null, ['number', 'number', 'number']),
    r2151: mod.cwrap('ym2151_render', null, ['number', 'number', 'number', 'number', 'number']),
    c2608: mod.cwrap('ym2608_create', 'number', ['number']),
    d2608: mod.cwrap('ym2608_destroy', null, ['number']),
    w2608: mod.cwrap('ym2608_write', null, ['number', 'number', 'number']),
    r2608: mod.cwrap('ym2608_render', null, ['number', 'number', 'number', 'number', 'number']),
  };
  return mod;
}

const CHUNK = 4096;
class WasmBuf {
  constructor(mod) {
    this.mod = mod;
    this.pL = mod._malloc(CHUNK * 4);
    this.pR = mod._malloc(CHUNK * 4);
  }
  renderInto(callRender, outL, outR, frames, sampleRate) {
    const { HEAPF32 } = this.mod;
    for (let off = 0; off < frames; off += CHUNK) {
      const n = Math.min(CHUNK, frames - off);
      HEAPF32.fill(0, this.pL / 4, this.pL / 4 + n);
      HEAPF32.fill(0, this.pR / 4, this.pR / 4 + n);
      callRender(this.pL, this.pR, n, sampleRate);
      for (let f = 0; f < n; f++) {
        outL[off + f] += HEAPF32[this.pL / 4 + f];
        outR[off + f] += HEAPF32[this.pR / 4 + f];
      }
    }
  }
}

// Shared key-off clocking machinery (see header comment). Subclasses
// implement _renderRaw(outL, outR, frames) which renders exactly
// `frames` samples starting at index 0 of the given buffers.
class KeyoffClockingCore {
  constructor() {
    this._needClock = false; // a key-off was written and not yet clocked
    this._pendL = [];        // samples generated early by _clockKeyoff()
    this._pendR = [];
    this._tL = new Float32Array(0);
    this._tR = new Float32Array(0);
  }
  _isKeyoff(addr, data) { return false; } // overridden per chip
  _beforeWrite(addr, data) {
    if (this._needClock) {
      // Clock the chip for 1 sample so the key-off edge is registered
      // before the new write lands. The sample is queued, not dropped:
      // render() emits it first, keeping the total sample count exact.
      const L = new Float32Array(1), R = new Float32Array(1);
      this._needClock = false;
      this._renderRaw(L, R, 1);
      this._pendL.push(L[0]); this._pendR.push(R[0]);
    }
    if (this._isKeyoff(addr, data)) this._needClock = true;
  }
  render(outL, outR, frames) {
    this._needClock = false; // rendering itself clocks any pending key-off
    let i = 0;
    while (this._pendL.length && i < frames) {
      outL[i] += this._pendL.shift();
      outR[i] += this._pendR.shift();
      i++;
    }
    const n = frames - i;
    if (n <= 0) return;
    if (i === 0) { this._renderRaw(outL, outR, n); return; }
    if (this._tL.length < n) { this._tL = new Float32Array(n); this._tR = new Float32Array(n); }
    const tL = this._tL.subarray(0, n), tR = this._tR.subarray(0, n);
    tL.fill(0); tR.fill(0);
    this._renderRaw(tL, tR, n);
    for (let f = 0; f < n; f++) { outL[i + f] += tL[f]; outR[i + f] += tR[f]; }
  }
}

export class YM2151YmfmCore extends KeyoffClockingCore {
  constructor(mod, clock = 3579545) {
    super();
    this.mod = mod;
    this.h = mod._fn.c2151(clock);
    this.buf = new WasmBuf(mod);
    this.sampleRate = 44100;
    this.vibIgnored = 0;
    this._kc = new Array(8).fill(0); // base (unmodulated) KC per channel
    this._kf = new Array(8).fill(0); // base KF per channel
    this._vib = new VibState();
    this._cL = new Float32Array(0); this._cR = new Float32Array(0);
  }
  _isKeyoff(addr, data) { return addr === 0x08 && ((data >> 3) & 0xF) !== 0xF; }
  write(addr, data) {
    this._beforeWrite(addr, data);
    if (addr >= 0x28 && addr < 0x30) this._kc[addr - 0x28] = data;
    else if (addr >= 0x30 && addr < 0x38) this._kf[addr - 0x30] = data;
    this.mod._fn.w2151(this.h, addr, data);
  }
  setVib(ch, depthSt, rateHz, delaySec, riseSec = 0) {
    if (!this._vib.set(ch, depthSt, rateHz, delaySec, riseSec)) {
      if (this._vib.clear(ch)) { // restore unmodulated pitch
        this.mod._fn.w2151(this.h, 0x28 + ch, this._kc[ch]);
        this.mod._fn.w2151(this.h, 0x30 + ch, this._kf[ch]);
      }
    }
  }
  _vibAdvance(sec) {
    for (const [ch, off] of this._vib.advance(sec)) {
      const kc = this._kc[ch], kf = this._kf[ch];
      const midiF = ((kc >> 4) + 1) * 12 + KC_CODE_TO_SEMI[kc & 15] + (kf >> 2) / 64;
      const m = midiToKCKF(midiF + off);
      this.mod._fn.w2151(this.h, 0x28 + ch, m.kc);
      this.mod._fn.w2151(this.h, 0x30 + ch, m.kf);
    }
  }
  _renderRaw(outL, outR, frames) {
    let done = 0;
    while (done < frames) {
      const n = Math.min(VIB_CHUNK, frames - done);
      if (this._cL.length < n) { this._cL = new Float32Array(n); this._cR = new Float32Array(n); }
      const cL = this._cL.subarray(0, n), cR = this._cR.subarray(0, n);
      cL.fill(0); cR.fill(0);
      this.buf.renderInto((pL, pR, nn, sr) => this.mod._fn.r2151(this.h, pL, pR, nn, sr), cL, cR, n, this.sampleRate);
      for (let f = 0; f < n; f++) { outL[done + f] += cL[f]; outR[done + f] += cR[f]; }
      done += n;
      this._vibAdvance(n / this.sampleRate); // every chunk incl. the last: LFO time must track rendered time 1:1 (2026-12-21 vibrato-delay fix)
    }
  }
}

export class YM2608YmfmCore extends KeyoffClockingCore {
  constructor(mod, ssgClock = 1996800, clock = 7987200) { // ssgClock: OPNA SSG = master/4 (round-2 fix)
    super();
    this.mod = mod;
    this.clock = clock;
    this._balFm = 1; this._balSsg = 1; // user FM/SSG balance (v30)
    this.h = mod._fn.c2608(clock);
    this.buf = new WasmBuf(mod);
    this.sampleRate = 44100;
    this.ssg = new SSGCore(ssgClock);
    this.vibIgnored = 0;
    this._sL = new Float32Array(CHUNK * 4);
    this._sR = new Float32Array(CHUNK * 4);
    this._fnum = new Array(6).fill(0);  // base (unmodulated) FNUM per FM ch
    this._block = new Array(6).fill(4); // base block per FM ch
    this._vib = new VibState();
    this._cL = new Float32Array(0); this._cR = new Float32Array(0);
  }
  _isKeyoff(addr, data) { return addr === 0x28 && ((data >> 4) & 0xF) !== 0xF; }
  write(addr, data) {
    this._beforeWrite(addr, data);
    if (addr < 0x10) { this.ssg.write(addr, data); return; }
    const part = addr >= 0x100 ? 1 : 0, a = addr & 0xFF, cho = a & 3;
    if (cho < 3) {
      const ci = part * 3 + cho;
      if (a >= 0xA0 && a <= 0xA2) this._fnum[ci] = (this._fnum[ci] & 0x700) | data;
      else if (a >= 0xA4 && a <= 0xA6) { this._block[ci] = (data >> 3) & 7; this._fnum[ci] = ((data & 7) << 8) | (this._fnum[ci] & 0xFF); }
    }
    this.mod._fn.w2608(this.h, addr, data);
  }
  setVib(ch, depthSt, rateHz, delaySec, riseSec = 0) {
    if (!this._vib.set(ch, depthSt, rateHz, delaySec, riseSec)) {
      if (this._vib.clear(ch)) this._writeFnum(ch, this._fnum[ch], this._block[ch]);
    }
  }
  _writeFnum(ci, fnum, block) {
    const part = ci >= 3 ? 0x100 : 0, cho = ci % 3;
    this.mod._fn.w2608(this.h, part + 0xA4 + cho, (block << 3) | (fnum >> 8));
    this.mod._fn.w2608(this.h, part + 0xA0 + cho, fnum & 0xFF);
  }
  _vibAdvance(sec) {
    for (const [ch, off] of this._vib.advance(sec)) {
      const fnum = this._fnum[ch], block = this._block[ch];
      if (!fnum) continue;
      const freq = fnum * this.clock / (144 * Math.pow(2, 21 - block));
      const nf = freqToFnum(freq * Math.pow(2, off / 12), this.clock);
      this._writeFnum(ch, nf.fnum, nf.block);
    }
  }
  setFmSsgBalance(fm, ssg) { this._balFm = fm; this._balSsg = ssg; }
  _renderRaw(outL, outR, frames) {
    // FM via ymfm, chunked so the pitch LFO can rewrite FNUM en route.
    // GAIN: ymfm's OPNA output is 0.48-0.50x the level fmgen produces
    // from the SAME register stream (measured on @19/@12/@6/@13 single
    // notes, round-2 diagnosis), while ymfm's OPM matches fmgen at
    // 0.99-1.01x. With the wrapper's flat 1/8192 scale for both chips,
    // every YM2608 part sat ~6 dB too low against the YM2151 parts --
    // the low-band deficit vs the reference (HYDDRA <100 Hz -8.6 dB).
    // Compensate x2 on the OPNA FM output only (SSG path unchanged).
    let done = 0;
    while (done < frames) {
      const n = Math.min(VIB_CHUNK, frames - done);
      if (this._cL.length < n) { this._cL = new Float32Array(n); this._cR = new Float32Array(n); }
      const cL = this._cL.subarray(0, n), cR = this._cR.subarray(0, n);
      cL.fill(0); cR.fill(0);
      this.buf.renderInto((pL, pR, nn, sr) => this.mod._fn.r2608(this.h, pL, pR, nn, sr), cL, cR, n, this.sampleRate);
      const fk = 2 * this._balFm;
      for (let f = 0; f < n; f++) { outL[done + f] += cL[f] * fk; outR[done + f] += cR[f] * fk; }
      done += n;
      this._vibAdvance(n / this.sampleRate); // every chunk incl. the last: LFO time must track rendered time 1:1 (2026-12-21 vibrato-delay fix)
    }
    // SSG via JS core, same 0.7 mix factor as iteration-1 YM2608Core
    if (this._sL.length < frames) { this._sL = new Float32Array(frames); this._sR = new Float32Array(frames); }
    const sL = this._sL.subarray(0, frames), sR = this._sR.subarray(0, frames);
    sL.fill(0); sR.fill(0);
    this.ssg.sampleRate = this.sampleRate;
    this.ssg.render(sL, sR, frames);
    const sk = 0.7 * this._balSsg;
    for (let f = 0; f < frames; f++) { outL[f] += sL[f] * sk; outR[f] += sR[f] * sk; }
  }
}
