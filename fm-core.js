// Compact register-driven FM cores for YM2151 (OPM) and YM2608 (OPNA FM+SSG).
// Written for this project (no third-party code). This is an approximation
// core: operator envelopes, detune and algorithm routing follow the
// datasheets, but it is NOT cycle-accurate like ymfm. The driver layer and
// the core share the same pitch formulas, so rendered pitch is consistent.
// The core interface (write(addr,data) + render()) is designed so a ymfm
// WASM core can replace it later without touching drivers.

const ML_TABLE = [0.5, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 10, 12, 12, 15, 15];
const DT1_CENTS = [0, 3, 6, 9, -3, -6, -9, -12]; // rough OPM/OPN DT1 steps (sign by value>=4 is -, handled below)
const DT2_ST = [0, 0.5, 2 / 3, 5 / 6]; // OPM DT2 coarse detune in semitones (approx)

function attackSec(rate) { return rate <= 0 ? Infinity : Math.pow(2, (31 - rate) / 3.5) * 0.0015; }
function decaySec(rate, scale = 3) { return rate <= 0 ? Infinity : Math.pow(2, (31 - rate) / 3.5) * 0.0015 * scale; }

class Op {
  constructor() {
    this.ar = 0; this.dr = 0; this.sr = 0; this.rr = 0; this.sl = 0; this.tl = 0;
    this.ks = 0; this.ml = 0; this.dt1 = 0; this.dt2 = 0; this.ams = 0;
    this.phase = 0; this.level = 0; this.state = 'off'; this.out = 0; this.prevOut = 0;
  }
  keyOn() { this.state = 'attack'; }
  keyOff() { if (this.state !== 'off') this.state = 'release'; }
  // returns current envelope gain 0..1
  envStep(dt) {
    switch (this.state) {
      case 'attack': {
        const t = attackSec(this.ar);
        this.level += dt / t;
        if (this.level >= 1) { this.level = 1; this.state = 'decay'; }
        break;
      }
      case 'decay': {
        const target = (15 - this.sl) / 15;
        const t = decaySec(this.dr);
        this.level -= dt / t;
        if (this.level <= target) { this.level = target; this.state = 'sustain'; }
        break;
      }
      case 'sustain': {
        if (this.sr > 0) { const t = decaySec(this.sr, 6); this.level = Math.max(0, this.level - dt / t); }
        break;
      }
      case 'release': {
        const t = decaySec(this.rr * 2 + 1, 1.2);
        this.level -= dt / t;
        if (this.level <= 0) { this.level = 0; this.state = 'off'; }
        break;
      }
    }
    const tlGain = Math.pow(2, -this.tl / 16);
    return this.level * tlGain;
  }
}

class FMChannel {
  constructor() {
    this.ops = [new Op(), new Op(), new Op(), new Op()];
    this.alg = 0; this.fb = 0; this.panL = true; this.panR = true;
    this.vib = { depthSt: 0, rateHz: 0, delaySec: 0, t: 0 };
  }
}

const ALG_ROUTING = [
  // [in1, in2, in3, in4, outputs] as functions of op outputs o[0..3]
  (o) => [0, o[0], o[1], o[2], o[3]],
  (o) => [0, 0, o[0] + o[1], o[2], o[3]],
  (o) => [0, 0, o[1], o[0] + o[2], o[3]],
  (o) => [0, o[0], 0, o[1] + o[2], o[3]],
  (o) => [0, o[0], 0, o[2], o[1] + o[3]],
  (o) => [0, o[0], o[0], o[0], o[1] + o[2] + o[3]],
  (o) => [0, o[0], 0, 0, o[1] + o[2] + o[3]],
  (o) => [0, 0, 0, 0, o[0] + o[1] + o[2] + o[3]],
];

class FMCoreBase {
  constructor(nch) {
    this.channels = Array.from({ length: nch }, () => new FMChannel());
    this.sampleRate = 44100;
  }
  setVib(ch, depthSt, rateHz, delaySec, riseSec = 0) {
    const c = this.channels[ch]; if (!c) return;
    c.vib = { depthSt, rateHz, delaySec, riseSec, t: -delaySec };
  }
  vibFactor(c, dt) {
    if (!c.vib.depthSt || !c.vib.rateHz) return 1;
    c.vib.t += dt;
    if (c.vib.t < 0) return 1;
    // Rise (L command's 6th parameter): the original driver ramps the
    // depth linearly over that many sine steps; every song here omits
    // it (rise = 0), so the depth is full from the delay end. The old
    // fixed 0.3 s fade-in was an invention of this implementation.
    const fade = c.vib.riseSec > 0 ? Math.min(1, c.vib.t / c.vib.riseSec) : 1;
    return Math.pow(2, Math.sin(2 * Math.PI * c.vib.rateHz * c.vib.t) * c.vib.depthSt * fade / 12);
  }
  renderChannel(c, freqOf, dt, out, frame) {
    // freqOf(opIndex, baseFreq) -> op freq; base freq computed by caller per channel
  }
  renderFM(outL, outR, frames, freqFn) {
    const dt = 1 / this.sampleRate;
    for (let f = 0; f < frames; f++) {
      for (let ci = 0; ci < this.channels.length; ci++) {
        const c = this.channels[ci];
        const base = freqFn(ci, c);
        if (!base) continue;
        const vf = this.vibFactor(c, dt);
        const outs = [0, 0, 0, 0];
        const gains = c.ops.map(op => op.envStep(dt));
        for (let oi = 0; oi < 4; oi++) {
          const op = c.ops[oi];
          if (op.state === 'off' && gains[oi] === 0) { outs[oi] = 0; continue; }
          const detCents = (DT1_CENTS[op.dt1 & 7] || 0) + (op.dt2 ? DT2_ST[op.dt2 & 3] * 100 : 0);
          const freq = base * ML_TABLE[op.ml & 15] * vf * Math.pow(2, detCents / 1200);
          op.phase += 2 * Math.PI * freq * dt;
          if (op.phase > 1e6) op.phase %= (2 * Math.PI);
        }
        const route = ALG_ROUTING[c.alg & 7];
        // two-pass: compute with previous outs for modulation (1-sample feedback path, standard in JS cores)
        const prev = c.ops.map(o => o.out);
        const fbVal = c.fb ? (prev[0] + c.ops[0].prevOut) / 2 * (c.fb / 7) * 0.9 : 0;
        for (let oi = 0; oi < 4; oi++) {
          const op = c.ops[oi];
          let mod = route(prev)[oi] || 0; // route() returns [in1,in2,in3,in4,out]
          if (oi === 0) mod = fbVal;
          const v = Math.sin(op.phase + mod * Math.PI) * gains[oi];
          outs[oi] = v;
          op.prevOut = prev[oi]; op.out = v;
        }
        const mixed = route(outs)[4] * 0.5;
        if (c.panL) outL[f] += mixed;
        if (c.panR) outR[f] += mixed;
      }
    }
  }
}

export class YM2151Core extends FMCoreBase {
  constructor() { super(8); this.kc = new Array(8).fill(0); this.kf = new Array(8).fill(0); }
  write(addr, data) {
    if (addr === 0x08) {
      const ch = data & 7, mask = (data >> 3) & 0xF;
      const c = this.channels[ch];
      c.ops.forEach((op, oi) => { if (mask & (1 << oi)) op.keyOn(); else if (op.state !== 'off') op.keyOff(); });
      return;
    }
    if (addr >= 0x20 && addr < 0x28) {
      const c = this.channels[addr - 0x20];
      c.panL = !!(data & 0x40); c.panR = !!(data & 0x80); c.fb = (data >> 3) & 7; c.alg = data & 7; return;
    }
    if (addr >= 0x28 && addr < 0x30) { this.kc[addr - 0x28] = data; return; }
    if (addr >= 0x30 && addr < 0x38) { this.kf[addr - 0x30] = data; return; }
    const blocks = [0x40, 0x60, 0x80, 0xA0, 0xC0, 0xE0];
    for (let b = 0; b < blocks.length; b++) {
      if (addr >= blocks[b] && addr < blocks[b] + 0x20) {
        const off = addr - blocks[b];
        const ch = off & 7, oi = Math.floor(off / 8);
        const op = this.channels[ch].ops[oi];
        switch (b) {
          case 0: op.dt1 = (data >> 4) & 7; op.ml = data & 15; break;
          case 1: op.tl = data & 127; break;
          case 2: op.ks = (data >> 6) & 3; op.ar = data & 31; break;
          case 3: op.ams = (data >> 7) & 1; op.dr = data & 31; break;
          case 4: op.dt2 = (data >> 6) & 3; op.sr = data & 31; break;
          case 5: op.sl = (data >> 4) & 15; op.rr = data & 15; break;
        }
        return;
      }
    }
  }
  freqOf(ci) {
    const kc = this.kc[ci], kf = this.kf[ci] >> 2;
    const oct = (kc >> 4) & 7, code = kc & 15;
    // Real OPM KC encoding (irregular table; codes 4/8/12 duplicate
    // E/G/A#, 14/15 are C/C# of the next octave). Inverse of the
    // driver's KC_CODE table. Iteration 1/2 decoded with the inverse
    // of the driver's equally wrong linear table, which cancelled
    // out on the JS path only and hid the ymfm pitch bug.
    const CODE_TO_SEMI = [1, 2, 3, 4, 4, 5, 6, 7, 7, 8, 9, 10, 10, 11, 12, 13];
    const midiEq = (oct + 1) * 12 + CODE_TO_SEMI[code] + kf / 64;
    return 440 * Math.pow(2, (midiEq - 69) / 12);
  }
  render(outL, outR, frames) {
    this.renderFM(outL, outR, frames, (ci) => this.freqOf(ci));
  }
}

// ---------------- SSG (AY-3-8910 compatible section of YM2608) ----------------
// SSG volume steps, aligned with fmgen's PSG table (psg.cpp
// SetVolume: adjacent register levels differ by 2 EmitTable indices
// of 1.5 dB each = ~3 dB per level, level 0 silent). The previous
// hand-made curve had levels 14 and 15 both at 1.0 and a hotter
// midrange than fmgen.
const SSG_VOL = Array.from({ length: 16 }, (_, v) => (v === 0 ? 0 : Math.pow(2, -(15 - v) / 2)));
// mmldrv2 software-envelope step tables (chipdrv/mdldrvSSG.cpp /
// mdldrvSPPCM.cpp, identical in both).
const ENV_PARAM32 = [0, 4, 8, 12, 16, 20, 25, 29, 33, 37, 41, 45, 49, 53, 57, 61, 66, 70, 74, 78, 82, 86, 90, 94, 98, 102, 107, 111, 115, 119, 123, 127];
const ENV_PARAM15 = [0, 8, 17, 25, 34, 42, 51, 59, 68, 76, 85, 93, 102, 110, 119, 127];
export { ENV_PARAM32, ENV_PARAM15 };
export class SSGCore {
  constructor(clock) {
    this.clock = clock; this.sampleRate = 44100;
    this.regs = new Uint8Array(16);
    this.phase = [0, 0, 0]; this.level = [0, 0, 0];
    this.noisePhase = 0; this.noiseLevel = 0; this.lfsr = 0x1FFFF;
    this.envPhase = 0; this.envStep = 0;
    this.modes = [1, 1, 1]; // per-channel: 1=tone, 2=noise, 3=both (driver sidecar)
    this.softEnv = [null, null, null];
    this.vib = [null, null, null]; // per-channel software pitch LFO (L command sidecar)
  }
  write(addr, data) { if (addr < 16) this.regs[addr] = data; }
  // Software vibrato for the SSG channels (MML L command, 'ssgVib'
  // sidecar op from the YM2608 driver). Same model as the FM paths
  // (FMCoreBase.setVib/vibFactor above and the WASM adapters'
  // VibState): depth in semitones, sine at rateHz, starting delaySec
  // after the note start, depth ramped over riseSec (the L command's
  // rise parameter; 0 = full depth at once, as in every song here);
  // depth/rate 0 disables.
  // Applied per sample to the effective tone period (the period
  // registers themselves keep the unmodulated base value, so no
  // base-period bookkeeping is needed here). Until this was wired,
  // every core path silently dropped the op and SSG parts never
  // vibrated (WORKLOG, HYDDRA boundary audit / detune audit notes).
  setVib(ch, depthSt, rateHz, delaySec, riseSec = 0) {
    if (!depthSt || !rateHz) { this.vib[ch] = null; return; }
    this.vib[ch] = { depthSt, rateHz, riseSec, t: -(delaySec || 0) };
  }
  setChannelMode(ch, mode) { this.modes[ch] = mode; }
  // Software envelope (MML E command) -- the ORIGINAL mmldrv2 state
  // machine (chipdrv/mdldrvSSG.cpp ssgEnv), not an FM-style ADSR:
  // env = [AR, DR, SL, SR, RR] in DRIVER field order -- the compiler
  // has already applied the genuine sequencer's permuted read of the
  // written values (mmldrv.cpp MMLDRV_CMD_ENV reads the compiled
  // stream as AR,DR,SR,RR,SL; see compiler.js and docs/SSG_AUDIT.md,
  // SSG envelope audit 2026-12-22); on key-on the level
  // restarts at 0 in step 1 (AR); one action runs every
  // dTimerInterval ticks of the driver tick (default 20, ~1 ms tick
  // -> 20 ms; the ESP command that could change it is unused in both
  // songs). AR adds ENV_PARAM32[AR], DR subtracts DR raw toward
  // 127-ENV_PARAM15[SL], SR subtracts SR raw toward 0; key-off moves
  // steps 1-3 to step 4 (RR), which subtracts ENV_PARAM15[RR] per
  // action (RR=15 cuts to 0 at once; RR=0 therefore never decays --
  // the original behaviour, kept). Output register level =
  // trunc(15 * envVol * chanVol / (127*127)), chanVol being the
  // channel's non-FM 0..127 volume. The previous implementation used
  // FM attack/decay time constants AND read the fields in the wrong
  // order (env[2] as SR, env[4] as SL). See docs/SRC_TRUTH.md.
  // setVolume on a channel whose soft envelope is running (v36,
  // tie state steps): MdlDrvSSG::setVolume stores m_iVolume and
  // writes the volume register ONLY when the envelope is off;
  // ssgEnv reads m_iVolume live on every action, so here only the
  // running machine's chanVol changes. With no envelope running
  // the driver has already written the register itself.
  setEnvVol(ch, vol127) {
    const e = this.softEnv[ch];
    if (e) e.chanVol = vol127;
  }
  setSoftEnv(ch, env, vol127, gateSec, intervalTicks) {
    if (!env) { this.softEnv[ch] = null; return; }
    this.softEnv[ch] = {
      ar: env[0] & 31, dr: env[1], sl: env[2] & 15, sr: env[3], rr: env[4] & 15,
      chanVol: vol127 ?? 127, vol: 0, step: 1, timer: 0, t: 0,
      gateSec: gateSec ?? Infinity,
      interval: Math.max(1, intervalTicks ?? 20) / 1000, // ESP (v26)
    };
  }
  softEnvLevel(ch, dt) {
    const e = this.softEnv[ch];
    if (!e) return null;
    e.t += dt;
    e.timer -= dt;
    while (e.timer <= 0 && e.step >= 1 && e.step <= 4) {
      const key = e.t < e.gateSec;
      switch (e.step) {
        case 1: // AR
          if (key) { e.vol += ENV_PARAM32[e.ar]; if (e.vol >= 127) { e.vol = 127; e.step = 2; } }
          else e.step = 4;
          break;
        case 2: { // DR
          if (key) {
            e.vol -= e.dr;
            const tgt = 127 - ENV_PARAM15[e.sl];
            if (e.vol <= tgt) { e.vol = tgt; e.step = 3; }
          } else e.step = 4;
          break;
        }
        case 3: // SR
          if (key) { e.vol -= e.sr; if (e.vol <= 0) { e.vol = 0; e.step = 4; } }
          else e.step = 4;
          break;
        case 4: // RR
          if (e.rr === 15) { e.vol = 0; e.step = 5; }
          else { e.vol -= ENV_PARAM15[e.rr]; if (e.vol <= 0) { e.vol = 0; e.step = 5; } }
          break;
      }
      e.timer += e.interval ?? 0.020;
    }
    const lvl = Math.max(0, Math.min(15, Math.trunc(15 * e.vol * e.chanVol / 16129)));
    return SSG_VOL[lvl];
  }
  render(outL, outR, frames) {
    const dt = 1 / this.sampleRate;
    const mixer = this.regs[0x07];
    // hardware envelope generator (simplified: shapes 8-15 continuous, others one-shot decay/rise)
    const envPeriod = ((this.regs[0x0C] << 8) | this.regs[0x0B]) || 1;
    const envFreq = this.clock / (256 * envPeriod);
    for (let f = 0; f < frames; f++) {
      // noise
      const np = Math.max(1, this.regs[0x06] & 0x1F);
      this.noisePhase += (this.clock / (16 * np)) * dt;
      if (this.noisePhase >= 1) {
        this.noisePhase -= 1;
        const bit = (this.lfsr & 1) ^ ((this.lfsr >> 3) & 1);
        this.lfsr = (this.lfsr >> 1) | (bit << 16);
        this.noiseLevel = this.lfsr & 1 ? 1 : -1;
      }
      this.envPhase += envFreq * dt;
      const shape = this.regs[0x0D] & 0x0F;
      let envVol = 0;
      { const p = this.envPhase % 1; envVol = (shape & 0x04) ? p : 1 - p; if (!(shape & 0x08)) envVol = this.envPhase >= 1 ? ((shape & 0x04) ? 1 : 0) : envVol; }
      for (let ch = 0; ch < 3; ch++) {
        const tp = ((this.regs[0x01 + ch * 2] & 0x0F) << 8) | this.regs[ch * 2];
        if (tp > 0) {
          // AY/SSG tone frequency is clock / (16 * TP) for the FULL
          // period, so the output must toggle at twice that rate.
          // Iteration 1/2 toggled at clock / (16 * TP) itself, putting
          // every SSG note one octave low (round-2 diagnosis).
          let effTp = tp;
          const v = this.vib[ch];
          if (v) {
            v.t += dt;
            if (v.t >= 0) {
              const fade = v.riseSec > 0 ? Math.min(1, v.t / v.riseSec) : 1;
              const offSt = Math.sin(2 * Math.PI * v.rateHz * v.t) * v.depthSt * fade;
              if (offSt) effTp = tp * Math.pow(2, -offSt / 12); // +offSt semitones = period / 2^(offSt/12)
            }
          }
          this.phase[ch] += (this.clock / (8 * effTp)) * dt;
          if (this.phase[ch] >= 1) { this.phase[ch] -= 1; this.level[ch] = this.level[ch] ? 0 : 1; }
        }
        const toneOff = (mixer >> ch) & 1, noiseOff = (mixer >> (3 + ch)) & 1;
        const mode = this.modes[ch];
        const useTone = !toneOff && (mode & 1), useNoise = !noiseOff && (mode & 2);
        let sig = 0;
        if (useTone) sig += this.level[ch] ? 1 : -0.4;
        if (useNoise) sig += this.noiseLevel * 0.7;
        if (!useTone && !useNoise) sig = 0;
        let vol;
        const soft = this.softEnvLevel(ch, dt);
        if (soft !== null) vol = soft;
        else if (this.regs[0x08 + ch] & 0x10) vol = envVol;
        else vol = SSG_VOL[this.regs[0x08 + ch] & 0x0F] / 1; // already 0..1 scaled table
        const v = sig * vol * 0.5;
        outL[f] += v; outR[f] += v;
      }
    }
  }
}

// ---------------- YM2608 ----------------
export class YM2608Core extends FMCoreBase {
  constructor(ssgClock, clock = 7987200) {
    super(6);
    this.fnum = new Array(6).fill(0); this.block = new Array(6).fill(4);
    this.ssg = new SSGCore(ssgClock);
    this.keyCode = [0, 1, 2, 4, 5, 6];
    this.clock = clock; // chip clock (YM2203 also runs at 7987200: the genuine SCCI2 substitute device is an OPNA — v32)
    this._balFm = 1; this._balSsg = 1; // user FM/SSG balance (v30)
    this._fL = new Float32Array(0); this._fR = new Float32Array(0);
  }
  setFmSsgBalance(fm, ssg) { this._balFm = fm; this._balSsg = ssg; }
  write(addr, data) {
    if (addr === 0x28) {
      const code = data & 7, mask = (data >> 4) & 0xF;
      const ci = this.keyCode.indexOf(code);
      if (ci >= 0) {
        const c = this.channels[ci];
        // OPN slot order in key register: bits 4-7 = op1, op2, op3, op4
        c.ops.forEach((op, oi) => { if (mask & (1 << oi)) op.keyOn(); else if (op.state !== 'off') op.keyOff(); });
      }
      return;
    }
    if (addr < 0x10) { this.ssg.write(addr, data); return; }
    const part = addr >= 0x100 ? 1 : 0;
    const a = addr & 0xFF;
    const cho = a & 3;
    if (cho > 2) return;
    const ci = part * 3 + cho;
    const c = this.channels[ci];
    if (a >= 0xA0 && a <= 0xA2) { this.fnum[ci] = (this.fnum[ci] & 0x700) | data; return; }
    if (a >= 0xA4 && a <= 0xA6) { this.block[ci] = (data >> 3) & 7; this.fnum[ci] = ((data & 7) << 8) | (this.fnum[ci] & 0xFF); return; }
    if (a >= 0xB0 && a <= 0xB2) { c.fb = (data >> 3) & 7; c.alg = data & 7; return; }
    if (a >= 0xB4 && a <= 0xB6) { c.panL = !!(data & 0x80); c.panR = !!(data & 0x40); return; }
    const blocks = [0x30, 0x40, 0x50, 0x60, 0x70, 0x80];
    for (let b = 0; b < blocks.length; b++) {
      if (a >= blocks[b] && a < blocks[b] + 0x10) {
        const off = a - blocks[b];
        const oi = Math.floor(off / 4); // reg offsets 0,4,8,12 = op1,op2,op3,op4 (driver writes in this order)
        const op = c.ops[oi];
        switch (b) {
          case 0: op.dt1 = (data >> 4) & 7; op.ml = data & 15; break;
          case 1: op.tl = data & 127; break;
          case 2: op.ks = (data >> 6) & 3; op.ar = data & 31; break;
          case 3: op.dr = data & 31; break; // AM-enable ignored
          case 4: op.sr = data & 31; break;
          case 5: op.sl = (data >> 4) & 15; op.rr = data & 15; break;
        }
        return;
      }
    }
  }
  freqOf(ci) {
    return this.fnum[ci] * this.clock / (144 * Math.pow(2, 21 - this.block[ci]));
  }
  render(outL, outR, frames) {
    if (this._balFm === 1) {
      this.renderFM(outL, outR, frames, (ci) => this.freqOf(ci));
    } else {
      if (this._fL.length < frames) { this._fL = new Float32Array(frames); this._fR = new Float32Array(frames); }
      const fL = this._fL.subarray(0, frames), fR = this._fR.subarray(0, frames);
      fL.fill(0); fR.fill(0);
      this.renderFM(fL, fR, frames, (ci) => this.freqOf(ci));
      for (let f = 0; f < frames; f++) { outL[f] += fL[f] * this._balFm; outR[f] += fR[f] * this._balFm; }
    }
    const sL = new Float32Array(frames), sR = new Float32Array(frames);
    this.ssg.sampleRate = this.sampleRate;
    this.ssg.render(sL, sR, frames);
    const sk = 0.7 * this._balSsg;
    for (let f = 0; f < frames; f++) { outL[f] += sL[f] * sk; outR[f] += sR[f] * sk; }
  }
}
