// fmgen (WASM) core adapters for WEB版MMLDRV (iteration 3).
// Implements the same write/render interface as src/engine/fm-core.js
// and src/engine/ymfm-core.js so drivers, the render tools and the
// AudioWorklet can swap cores without changes:
//   write(addr, data), render(outL, outR, frames), setVib(...),
//   and for YM2608 a .ssg object with setSoftEnv/setChannelMode.
//
// fmgen: FM Sound Generator (OPM/OPNA) by cisc, Copyright (C) cisc
// 1998, 2003. Source supplied by the user from the author's original
// distribution (third_party/fmgen_user/fmgen/, fmgen 008, sources
// UNMODIFIED); built with Emscripten via src/wasm/fmgen_wrapper.cpp.
// Licence terms (readme.txt): attribution, free-of-charge distribution,
// modifications must be stated, readme must accompany source
// redistribution, commercial use needs the author's consent. This
// project is local / free / non-commercial.
//
// YM2608 strategy: FM registers (>= 0x10, incl. part II at >= 0x100)
// go to the fmgen OPNA. SSG registers (0x00-0x0D) ALSO go to the
// fmgen OPNA's internal PSG by default (ssgMode 'fmgen', user
// directive 2026-12-22: "use the FMGEN core" for SSG too -- the JS
// SSGCore measured -7.91 dB RMS below fmgen's PSG at every register
// volume, see tools/ssg-audit-lab.mjs and docs/SSG_AUDIT.md). The
// driver's software envelope (E command) and SSG vibrato are
// sidecars the hardware SSG does not implement; FmgenSsgFacade
// realises them the same way the adapters realise FM vibrato -- as
// timed register rewrites (volume register for the envelope,
// period registers for vibrato) driven from the render loop, using
// the same mmldrv2 state machine as SSGCore. Setting
// core.ssgMode = 'js' before playback restores the previous routing
// (SSG registers to the JS SSGCore, mixed at 0.7) as a fallback;
// the ymfm and JS cores keep the JS SSGCore throughout.
//
// No key-off clocking workaround is needed here (unlike ymfm): fmgen
// applies key on/off immediately inside SetReg (Channel4::KeyControl),
// so a key-off and the next key-on written back-to-back still produce
// a fresh attack.
//
// PITCH LFO (vib sidecar): the MML L1 command is a driver-level effect
// with no input on the real chips. The JS core implements it
// internally; the ymfm adapters wire it by tracking each channel's
// base pitch registers and rewriting them with an LFO offset every
// VIB_CHUNK samples during render. These fmgen adapters do exactly the
// same (same model as src/engine/ymfm-core.js and the JS core: delay,
// then a rise ramp -- the L command's rise parameter, 0/full depth in
// every song here --, sine at rateHz, depth in semitones), implemented
// entirely in this adapter -- the fmgen sources stay unmodified.
// Before this wiring, setVib() here just counted and dropped every
// call, so all vibrato disappeared from the fmgen renders (HYDDRA
// uses L1 on its main FM parts, VALKEN too).
import { SSGCore, ENV_PARAM32, ENV_PARAM15 } from './fm-core.js?v=v36';
import { midiToKCKF } from './ym2151.js?v=v36';
import { freqToFnum } from './ym2608.js?v=v36';
// The Emscripten glue is pulled in by STATIC import: AudioWorklet-
// GlobalScope forbids import() (dynamic import), which the previous
// loadFmgen() relied on -- in a real browser both WASM cores failed
// to load inside the worklet and playback silently fell back to the
// JS approximation core (2026-12-22, found by live-site testing;
// the Node verification harness cannot detect this because import()
// and fetch() exist there).
import fmgenFactory from './fmgen.js?v=v36';

const VIB_CHUNK = 256;
const KC_CODE_TO_SEMI = [1, 2, 3, 4, 4, 5, 6, 7, 7, 8, 9, 10, 10, 11, 12, 13]; // inverse of driver KC table
class VibState {
  constructor() { this.ch = []; } // per channel: {depthSt, rateHz, riseSec, t, lastOff} | null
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
      // Rise = the L command's 6th parameter (sine steps in the
      // original driver); omitted (= 0) in every song here, so the
      // depth is full from the delay end. The old fixed 0.3 s fade
      // was an invention of this implementation.
      const fade = v.riseSec > 0 ? Math.min(1, v.t / v.riseSec) : 1;
      const off = v.depthSt * Math.sin(2 * Math.PI * v.rateHz * v.t) * fade;
      if (Math.abs(off - v.lastOff) > 1 / 128) { v.lastOff = off; out.push([ch, off]); }
    }
    return out;
  }
}

// SSG software-envelope machine for the fmgen path: the SAME
// mmldrv2 state machine as SSGCore.softEnvLevel (chipdrv/
// mdldrvSSG.cpp ssgEnv; see fm-core.js), but instead of producing an
// amplitude it produces the SSG register level 0..15, which the
// facade writes into the fmgen PSG's volume register -- exactly how
// the original driver realises the E command on hardware (timed
// volume-register rewrites). Advance is sliced at <=2 ms so the
// gate-boundary evaluation granularity matches SSGCore's per-sample
// advance to within one envelope action (actions fire every 20 ms).
export class SsgEnvMachine {
  constructor(env, vol127, gateSec, intervalTicks) {
    this.ar = env[0] & 31; this.dr = env[1]; this.sl = env[2] & 15;
    this.sr = env[3]; this.rr = env[4] & 15;
    this.chanVol = vol127 ?? 127;
    this.vol = 0; this.step = 1; this.timer = 0; this.t = 0;
    this.gateSec = gateSec ?? Infinity;
    this.interval = Math.max(1, intervalTicks ?? 20) / 1000; // ESP (v26)
  }
  advance(dt) {
    let left = dt;
    while (left > 0) {
      const d = Math.min(left, 0.002);
      left -= d;
      this.t += d; this.timer -= d;
      while (this.timer <= 0 && this.step >= 1 && this.step <= 4) {
        const key = this.t < this.gateSec;
        switch (this.step) {
          case 1: // AR
            if (key) { this.vol += ENV_PARAM32[this.ar]; if (this.vol >= 127) { this.vol = 127; this.step = 2; } }
            else this.step = 4;
            break;
          case 2: // DR
            if (key) {
              this.vol -= this.dr;
              const tgt = 127 - ENV_PARAM15[this.sl];
              if (this.vol <= tgt) { this.vol = tgt; this.step = 3; }
            } else this.step = 4;
            break;
          case 3: // SR
            if (key) { this.vol -= this.sr; if (this.vol <= 0) { this.vol = 0; this.step = 4; } }
            else this.step = 4;
            break;
          case 4: // RR
            if (this.rr === 15) { this.vol = 0; this.step = 5; }
            else { this.vol -= ENV_PARAM15[this.rr]; if (this.vol <= 0) { this.vol = 0; this.step = 5; } }
            break;
        }
        this.timer += this.interval ?? 0.020;
      }
    }
    return Math.max(0, Math.min(15, Math.trunc(15 * this.vol * this.chanVol / 16129)));
  }
}

// SSG facade for the fmgen path (ssgMode 'fmgen'): exposes the same
// sidecar interface the drivers/tools/worklet use on SSGCore
// (setSoftEnv / setChannelMode / setVib / sampleRate), but every SSG
// register ends up in the fmgen OPNA's internal PSG. Plain register
// writes pass through (period writes are tracked so vibrato can
// offset them); while a channel's software envelope is active the
// envelope machine owns its volume register and plain volume writes
// are suppressed -- the same precedence SSGCore.render applies.
export class FmgenSsgFacade {
  constructor(writeChip) {
    this._write = writeChip; // (addr, data) -> OPNA::SetReg via WASM
    this.sampleRate = 44100; // interface parity with SSGCore (advance() takes seconds)
    this.baseTp = [0, 0, 0]; // unmodulated tone period per channel
    this._tpShadow = [-1, -1, -1]; // last period actually written (post-vibrato)
    this._volShadow = [-1, -1, -1];
    this.env = [null, null, null];
    this.vib = [null, null, null];
    this.modes = [1, 1, 1];
    // SSGCore's effective power-on state: modes tone-only on all
    // channels (its regs[0x07] starts 0 and mode gates the noise).
    // In register terms that is tone enabled / noise disabled.
    this.mixer = 0x38;
    this._misc = {}; // last values of 0x06 / 0x0B-0x0D (cloneInto)
    this._write(0x07, this.mixer);
  }
  setChannelMode(ch, mode) {
    this.modes[ch] = mode;
    const m = (this.mixer & ~(1 << ch) & ~(1 << (3 + ch)))
      | ((mode & 1) ? 0 : (1 << ch)) | ((mode & 2) ? 0 : (1 << (3 + ch)));
    if (m !== this.mixer) { this.mixer = m; this._write(0x07, m); }
  }
  setSoftEnv(ch, env, vol127, gateSec, intervalTicks) {
    this.env[ch] = env ? new SsgEnvMachine(env, vol127, gateSec, intervalTicks) : null;
    if (!env) this._volShadow[ch] = -1; // resync on the next plain volume write
  }
  // setVolume while the envelope machine owns the register (v36,
  // tie state steps): only the level reference changes, as in
  // MdlDrvSSG::setVolume (no register write while bEnable).
  setEnvVol(ch, vol127) {
    if (this.env[ch]) this.env[ch].chanVol = vol127;
  }
  setVib(ch, depthSt, rateHz, delaySec, riseSec = 0) {
    if (!depthSt || !rateHz) {
      if (this.vib[ch]) { this.vib[ch] = null; this._writePeriod(ch, this.baseTp[ch], true); }
      return;
    }
    this.vib[ch] = { depthSt, rateHz, riseSec, t: -(delaySec || 0) };
  }
  writeReg(addr, data) {
    if (addr <= 0x05) { // tone period: track base, write vibrato-offset value
      const ch = addr >> 1;
      if (addr & 1) this.baseTp[ch] = ((data & 0x0F) << 8) | (this.baseTp[ch] & 0xFF);
      else this.baseTp[ch] = (this.baseTp[ch] & 0xF00) | data;
      this._writePeriod(ch, this._effTp(ch), false);
      return;
    }
    if (addr === 0x07) { // direct mixer write: keep mode shadow in sync
      this.mixer = data;
      for (let ch = 0; ch < 3; ch++)
        this.modes[ch] = (((data >> ch) & 1) ? 0 : 1) | (((data >> (3 + ch)) & 1) ? 0 : 2);
      this._write(addr, data);
      return;
    }
    if (addr >= 0x08 && addr <= 0x0A) {
      const ch = addr - 0x08;
      if (this.env[ch]) return; // envelope machine owns this register
      this._volShadow[ch] = data;
      this._write(addr, data);
      return;
    }
    this._misc[addr] = data; // shadowed for cloneInto (SSG twin sync)
    this._write(addr, data); // 0x06 noise period, 0x0B-0x0D HW envelope
  }
  // Copy the full SSG state into another facade (v30): used when
  // the SSG-only twin instance is created after writes already
  // flowed (a first mid-song FM/SSG balance change), so the twin
  // renders the same SSG the main instance does.
  cloneInto(other) {
    other.mixer = this.mixer;
    other.modes = [...this.modes];
    other._write(0x07, this.mixer);
    for (const a of [0x06, 0x0B, 0x0C, 0x0D])
      if (a in this._misc) other._write(a, this._misc[a]);
    for (let ch = 0; ch < 3; ch++) {
      other.baseTp[ch] = this.baseTp[ch];
      other.vib[ch] = this.vib[ch] ? { ...this.vib[ch] } : null;
      other.env[ch] = this.env[ch]
        ? Object.assign(Object.create(SsgEnvMachine.prototype), this.env[ch]) : null;
      other._volShadow[ch] = this._volShadow[ch];
      if (!this.env[ch] && this._volShadow[ch] >= 0) other._write(0x08 + ch, this._volShadow[ch]);
      other._writePeriod(ch, other._effTp(ch), true);
    }
  }
  _effTp(ch) {
    const v = this.vib[ch];
    if (!v || v.t < 0 || !this.baseTp[ch]) return this.baseTp[ch];
    const fade = v.riseSec > 0 ? Math.min(1, v.t / v.riseSec) : 1;
    const offSt = Math.sin(2 * Math.PI * v.rateHz * v.t) * v.depthSt * fade;
    if (!offSt) return this.baseTp[ch];
    return Math.max(1, Math.min(0xFFF, Math.round(this.baseTp[ch] * Math.pow(2, -offSt / 12))));
  }
  _writePeriod(ch, tp, force) {
    if (!force && tp === this._tpShadow[ch]) return;
    this._tpShadow[ch] = tp;
    this._write(ch * 2, tp & 0xFF);
    this._write(ch * 2 + 1, (tp >> 8) & 0x0F);
  }
  // Advance envelope machines and vibrato by sec seconds, emitting
  // register rewrites on change. Called once per render chunk.
  advance(sec) {
    for (let ch = 0; ch < 3; ch++) {
      const e = this.env[ch];
      if (e) {
        const lvl = e.advance(sec);
        if (lvl !== this._volShadow[ch]) { this._volShadow[ch] = lvl; this._write(0x08 + ch, lvl); }
      }
      const v = this.vib[ch];
      if (v) { v.t += sec; this._writePeriod(ch, this._effTp(ch), false); }
    }
  }
}

// WASM instantiation for the worklet (2026-12-22 fix): the worklet
// scope has no fetch/XMLHttpRequest either, and this glue build
// ignores Module.wasmBinary entirely (it always calls
// instantiateAsync(void 0, file), i.e. it would fetch the .wasm).
// The only fetch-free path is the glue's instantiateWasm hook: the
// WASM bytes are fetched on the MAIN thread (src/app.js) and reach
// the worklet inside the init message (worklet.js passes
// d.fmgenWasmBinary here). Instantiation failures reject loadFmgen
// via the race below so the worklet's fallback chain still works.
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

export async function loadFmgen(wasmBinary) {
  let fail;
  const failed = new Promise((_, rej) => { fail = rej; });
  const mod = await Promise.race([fmgenFactory(glueArgs(wasmBinary, fail)), failed]);
  mod._fn = {
    c2151: mod.cwrap('fm2151_create', 'number', ['number']),
    d2151: mod.cwrap('fm2151_destroy', null, ['number']),
    w2151: mod.cwrap('fm2151_write', null, ['number', 'number', 'number']),
    r2151: mod.cwrap('fm2151_render', null, ['number', 'number', 'number', 'number', 'number']),
    c2608: mod.cwrap('fm2608_create', 'number', ['number']),
    d2608: mod.cwrap('fm2608_destroy', null, ['number']),
    w2608: mod.cwrap('fm2608_write', null, ['number', 'number', 'number']),
    r2608: mod.cwrap('fm2608_render', null, ['number', 'number', 'number', 'number', 'number']),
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

export class YM2151FmgenCore {
  constructor(mod, clock = 3579545) {
    this.mod = mod;
    this.h = mod._fn.c2151(clock);
    if (!this.h) throw new Error('fmgen: OPM Init failed');
    this.buf = new WasmBuf(mod);
    this.sampleRate = 44100;
    this.vibIgnored = 0; // legacy counter; setVib is wired now, stays 0
    this._kc = new Array(8).fill(0); // base (unmodulated) KC per channel
    this._kf = new Array(8).fill(0); // base KF per channel
    this._vib = new VibState();
  }
  write(addr, data) {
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
  render(outL, outR, frames) {
    // Chunked so the pitch LFO can rewrite KC/KF en route (VIB_CHUNK
    // samples at a time, same cadence as the ymfm adapter). fmgen's
    // Mix() is sample-exact regardless of call size, so chunking does
    // not change the unmodulated output.
    let done = 0;
    while (done < frames) {
      const n = Math.min(VIB_CHUNK, frames - done);
      this.buf.renderInto((pL, pR, nn, sr) => this.mod._fn.r2151(this.h, pL, pR, nn, sr),
        outL.subarray(done, done + n), outR.subarray(done, done + n), n, this.sampleRate);
      done += n;
      this._vibAdvance(n / this.sampleRate); // every chunk incl. the last: LFO time must track rendered time 1:1 (2026-12-21 vibrato-delay fix)
    }
  }
}

export class YM2608FmgenCore {
  constructor(mod, ssgClock = 1996800, clock = 7987200, opts = {}) { // ssgClock: OPNA SSG = master/4 (round-2 diagnosis fix, shared SSGCore)
    this.mod = mod;
    this._clock = clock;
    this.h = mod._fn.c2608(clock);
    if (!this.h) throw new Error('fmgen: OPNA Init failed');
    this.buf = new WasmBuf(mod);
    this.sampleRate = 44100;
    this._ssgJs = new SSGCore(ssgClock);
    this._ssgFm = new FmgenSsgFacade((addr, data) => this.mod._fn.w2608(this.h, addr, data));
    // SSG-only trim (linear, default 1 = off). When set != 1 in
    // ssgMode 'fmgen', a second OPNA instance is run in parallel
    // receiving ONLY the SSG register stream (via a twin facade fed
    // the same writes/sidecars and advanced on the same chunk
    // cadence), and the output becomes full + (trim-1) * ssgOnly --
    // exactly the stem-synthesis formula the approved HYDDRA
    // preview used (tools/ssgtrim-stems.mjs proved the partition
    // full = FM + SSG exact to the int16 recovery floor). Used for
    // the user-approved HYDDRA SSG -2 dB (mix-gains.js
    // MIX_SSG_TRIM_DB); VALKEN keeps trim 1. Set before playback.
    this._ssgTrim = 1;
    this._balFm = 1; this._balSsg = 1; // user FM/SSG balance (v30, setFmSsgBalance)
    this._h2 = null; this._buf2 = null; this._ssgFm2 = null; this._ssgBoth = null;
    this._xL = null; this._xR = null;
    // SSG source: 'fmgen' (default) = fmgen's internal PSG via the
    // facade; 'js' = legacy JS SSGCore fallback. Set before playback;
    // the two backends keep independent state, so switching mid-song
    // is not supported.
    this._ssgMode = opts.ssgMode === 'js' ? 'js' : 'fmgen';
    this.vibIgnored = 0; // legacy counter; setVib is wired now, stays 0
    this._sL = new Float32Array(CHUNK * 4);
    this._sR = new Float32Array(CHUNK * 4);
    this._fnum = new Array(6).fill(0);  // base (unmodulated) FNUM per FM ch
    this._block = new Array(6).fill(4); // base block per FM ch
    this._vib = new VibState();
  }
  get ssgMode() { return this._ssgMode; }
  set ssgMode(m) { if (m === 'js' || m === 'fmgen') this._ssgMode = m; }
  get ssgTrim() { return this._ssgTrim; }
  set ssgTrim(v) {
    const t = (typeof v === 'number' && v > 0) ? v : 1;
    this._ssgTrim = t;
    // Twin creation itself lives in _ensureTwin (v30); the trim
    // needs it whenever the composed SSG coefficient differs from
    // the FM coefficient (with balance 1/1: exactly t !== 1, the
    // pre-v30 condition).
    if (this._ssgMode === 'fmgen' && t * this._balSsg - this._balFm !== 0) this._ensureTwin();
  }
  get ssg() { return this._ssgMode === 'fmgen' ? (this._ssgBoth || this._ssgFm) : this._ssgJs; }
  write(addr, data) {
    if (addr < 0x10) {
      if (this._ssgMode === 'fmgen') {
        this._ssgFm.writeReg(addr, data);
        if (this._ssgFm2) this._ssgFm2.writeReg(addr, data);
      }
      else this._ssgJs.write(addr, data);
      return;
    }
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
      const freq = fnum * this._clock / (144 * Math.pow(2, 21 - block));
      const nf = freqToFnum(freq * Math.pow(2, off / 12), this._clock);
      this._writeFnum(ch, nf.fnum, nf.block);
    }
  }
  // User FM/SSG balance (v30): linear gains applied around the
  // staging trim — the effective SSG gain is ssgTrim * ssg and the
  // FM gain is fm, so (1, 1) reproduces the pre-v30 mix exactly
  // (including HYDDRA's trim-only path). In ssgMode 'fmgen' the
  // output is fm*full + (ssgTrim*ssg - fm)*ssgOnly, which needs
  // the SSG-only twin instance whenever the second coefficient is
  // non-zero; _ensureTwin creates it on demand.
  setFmSsgBalance(fm, ssg) {
    this._balFm = fm; this._balSsg = ssg;
    if (this._ssgMode === 'fmgen' && this._ssgTrim * ssg - fm !== 0) this._ensureTwin();
  }
  _ensureTwin() {
    if (this._h2 || this._ssgMode !== 'fmgen') return;
    this._h2 = this.mod._fn.c2608(this._clock);
    if (!this._h2) throw new Error('fmgen: OPNA Init failed (SSG twin instance)');
    this._buf2 = new WasmBuf(this.mod);
    this._ssgFm2 = new FmgenSsgFacade((addr, data) => this.mod._fn.w2608(this._h2, addr, data));
    this._xL = new Float32Array(CHUNK); this._xR = new Float32Array(CHUNK);
    const f1 = this._ssgFm, f2 = this._ssgFm2;
    this._ssgBoth = {
      setSoftEnv: (ch, env, vol127, gateSec, intervalTicks) => { f1.setSoftEnv(ch, env, vol127, gateSec, intervalTicks); f2.setSoftEnv(ch, env, vol127, gateSec, intervalTicks); },
      setChannelMode: (ch, mode) => { f1.setChannelMode(ch, mode); f2.setChannelMode(ch, mode); },
      setVib: (ch, d, r, dl, rs) => { f1.setVib(ch, d, r, dl, rs); f2.setVib(ch, d, r, dl, rs); },
    };
    Object.defineProperty(this._ssgBoth, 'sampleRate', {
      get: () => f1.sampleRate,
      set: (val) => { f1.sampleRate = val; f2.sampleRate = val; },
    });
    // The twin must hold the SSG state written SO FAR (a balance
    // change can arrive mid-song): clone the main facade's state
    // (periods, mixer, volumes, envelope/vibrato machines).
    if (this._ssgFm) this._ssgFm.cloneInto(this._ssgFm2);
  }
  render(outL, outR, frames) {
    // FM via fmgen, chunked so the pitch LFO can rewrite FNUM en route.
    // In ssgMode 'fmgen' the SSG sounds inside the same chip render;
    // the facade's envelope/vibrato register rewrites advance on the
    // same chunk cadence as the FM LFO.
    const fmU = this._balFm ?? 1;
    const ssgTot = this._ssgTrim * (this._balSsg ?? 1);
    let done = 0;
    while (done < frames) {
      const n = Math.min(VIB_CHUNK, frames - done);
      const sec = n / this.sampleRate;
      if (fmU === 1) {
        this.buf.renderInto((pL, pR, nn, sr) => this.mod._fn.r2608(this.h, pL, pR, nn, sr),
          outL.subarray(done, done + n), outR.subarray(done, done + n), n, this.sampleRate);
        if (this._h2) {
          // SSG-only twin instance: same chunk size/cadence, facade
          // advanced with the same sec, then out += (ssgTot-1) * ssg.
          const xL = this._xL.subarray(0, n), xR = this._xR.subarray(0, n);
          xL.fill(0); xR.fill(0);
          this._buf2.renderInto((pL, pR, nn, sr) => this.mod._fn.r2608(this._h2, pL, pR, nn, sr),
            xL, xR, n, this.sampleRate);
          this._ssgFm2.advance(sec);
          const k = ssgTot - 1;
          for (let f = 0; f < n; f++) { outL[done + f] += k * xL[f]; outR[done + f] += k * xR[f]; }
        }
      } else {
        // fmU != 1: render the full mix into scratch, scale, and
        // add the twin's SSG-only contribution with the composed
        // coefficient (ssgTot - fmU).
        if (this._sL.length < n) { this._sL = new Float32Array(n); this._sR = new Float32Array(n); }
        const fL = this._sL.subarray(0, n), fR = this._sR.subarray(0, n);
        fL.fill(0); fR.fill(0);
        this.buf.renderInto((pL, pR, nn, sr) => this.mod._fn.r2608(this.h, pL, pR, nn, sr),
          fL, fR, n, this.sampleRate);
        if (this._h2) {
          const xL = this._xL.subarray(0, n), xR = this._xR.subarray(0, n);
          xL.fill(0); xR.fill(0);
          this._buf2.renderInto((pL, pR, nn, sr) => this.mod._fn.r2608(this._h2, pL, pR, nn, sr),
            xL, xR, n, this.sampleRate);
          this._ssgFm2.advance(sec);
          const k = ssgTot - fmU;
          for (let f = 0; f < n; f++) { outL[done + f] += fmU * fL[f] + k * xL[f]; outR[done + f] += fmU * fR[f] + k * xR[f]; }
        } else {
          for (let f = 0; f < n; f++) { outL[done + f] += fmU * fL[f]; outR[done + f] += fmU * fR[f]; }
        }
      }
      done += n;
      this._vibAdvance(sec); // every chunk incl. the last: LFO time must track rendered time 1:1 (2026-12-21 vibrato-delay fix)
      if (this._ssgMode === 'fmgen') this._ssgFm.advance(sec);
    }
    if (this._ssgMode === 'js') {
      // Fallback: SSG via JS core, same 0.7 mix factor as the JS and
      // ymfm paths (measures -7.91 dB RMS under fmgen's PSG, see
      // docs/SSG_AUDIT.md -- kept only as a fallback).
      if (this._sL.length < frames) { this._sL = new Float32Array(frames); this._sR = new Float32Array(frames); }
      const sL = this._sL.subarray(0, frames), sR = this._sR.subarray(0, frames);
      sL.fill(0); sR.fill(0);
      this._ssgJs.sampleRate = this.sampleRate;
      this._ssgJs.render(sL, sR, frames);
      const jk = 0.7 * ssgTot;
      for (let f = 0; f < frames; f++) { outL[f] += sL[f] * jk; outR[f] += sR[f] * jk; }
    }
  }
}
