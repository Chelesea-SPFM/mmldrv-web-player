// SPW EF effect (mmldrv2.txt: "EFn1,n2,n3,n4").
//   n1: reverb coefficient 0..127  -> per-channel reverb send = n1/127
//   n2: reverb pattern     0..3    -> reverb preset (room size / decay)
//   n3: echo coefficient   0..127  -> per-channel echo send = n3/127,
//                                     feedback = 0.75 * (n3/127)
//   n4: echo time          0..999 ms -> feedback delay length
//
// The spec defines only these parameters; the DSP internals of the
// original SPPCM/SCCI path are not documented, so the networks below
// are a documented interpretation (see WORKLOG "EF実装"):
// - Echo: per-channel stereo feedback delay. The delay line lives in
//   the channel state, not in a voice, so repeats ring out after the
//   voice itself has ended (key-off tail).
// - Reverb: one shared stereo Schroeder reverb per SPW module
//   (4 parallel lowpass comb filters + 2 series allpass filters,
//   Freeverb-style), fed by the per-channel sends. Pattern selects
//   comb length scale / feedback from the preset table.
// Echo and reverb are parallel sends from the channel dry signal.
//
// Usage (worklet and offline renderers share this class):
//   fx.setParams(ch, op)       on an 'ef' op
//   fx.beginBlock(n)           once per render block/segment
//   voice loop: if (fx.active(ch)) { const d = fx.dry(ch); d.L[f] += vl; d.R[f] += vr; }
//   fx.process(outL, outR, n)  after the voice loop; adds wet signal

const PATTERNS = [
  { size: 1.00, fb: 0.78 }, // 0: medium room
  { size: 0.72, fb: 0.72 }, // 1: small / tight
  { size: 1.28, fb: 0.84 }, // 2: large
  { size: 1.55, fb: 0.88 }, // 3: hall
];
const COMB_BASE = [1116, 1188, 1277, 1356]; // at 44.1 kHz
const ALLPASS_BASE = [556, 441];
const STEREO_SPREAD = 23;
const COMB_DAMP = 0.2;
const REV_IN = 0.3;   // reverb input trim (4 parallel combs sum hot)
const REV_OUT = 0.5;  // reverb return level
const ECHO_FB_PER_SEND = 0.75;

class Comb {
  constructor(len, fb) {
    this.buf = new Float32Array(Math.max(1, len));
    this.idx = 0; this.store = 0; this.fb = fb;
  }
  process(input) {
    const out = this.buf[this.idx];
    this.store = out * (1 - COMB_DAMP) + this.store * COMB_DAMP;
    this.buf[this.idx] = input + this.store * this.fb;
    this.idx = (this.idx + 1) % this.buf.length;
    return out;
  }
}

class Allpass {
  constructor(len) { this.buf = new Float32Array(Math.max(1, len)); this.idx = 0; }
  process(input) {
    const bufout = this.buf[this.idx];
    const out = bufout - input;
    this.buf[this.idx] = input + bufout * 0.5;
    this.idx = (this.idx + 1) % this.buf.length;
    return out;
  }
}

class SchroederReverb {
  constructor(sampleRate) {
    this.sr = sampleRate;
    this.pattern = -1;
    this.setPattern(0);
  }
  setPattern(p) {
    p = Math.max(0, Math.min(3, p | 0));
    if (p === this.pattern) return;
    this.pattern = p;
    const { size, fb } = PATTERNS[p];
    const scale = size * this.sr / 44100;
    const mk = (base, spread) => base.map(b => new Comb(Math.round(b * scale) + spread, fb));
    this.combsL = mk(COMB_BASE, 0);
    this.combsR = mk(COMB_BASE, STEREO_SPREAD);
    const ap = (base, spread) => base.map(b => new Allpass(Math.round(b * scale) + spread));
    this.apsL = ap(ALLPASS_BASE, 0);
    this.apsR = ap(ALLPASS_BASE, STEREO_SPREAD);
  }
  // in: mono-ish send sum (stereo kept separate); adds wet into outL/outR
  process(inL, inR, outL, outR, n) {
    for (let f = 0; f < n; f++) {
      let l = 0, r = 0;
      const il = inL[f] * REV_IN, ir = inR[f] * REV_IN;
      for (let i = 0; i < 4; i++) { l += this.combsL[i].process(il); r += this.combsR[i].process(ir); }
      for (const a of this.apsL) l = a.process(l);
      for (const a of this.apsR) r = a.process(r);
      outL[f] += l * REV_OUT;
      outR[f] += r * REV_OUT;
    }
  }
  reset() { const p = this.pattern; this.pattern = -1; this.setPattern(p); } // rebuild = zeroed buffers
}

export class SPWFx {
  constructor(sampleRate) {
    this.sr = sampleRate;
    this.channels = new Map(); // ch -> state
    this.reverb = new SchroederReverb(sampleRate);
    this.revInL = null; this.revInR = null;
  }
  _state(ch) {
    let c = this.channels.get(ch);
    if (!c) {
      c = {
        revSend: 0, echoSend: 0, echoFb: 0,
        delayL: new Float32Array(1), delayR: new Float32Array(1), dIdx: 0,
        dryL: null, dryR: null,
      };
      this.channels.set(ch, c);
    }
    return c;
  }
  setParams(ch, p) {
    const c = this._state(ch);
    const clamp127 = (v) => Math.max(0, Math.min(127, v || 0)) / 127;
    c.revSend = clamp127(p.reverb);
    c.echoSend = clamp127(p.echo);
    c.echoFb = c.echoSend * ECHO_FB_PER_SEND;
    const len = Math.max(1, Math.min(this.sr, Math.round((p.echoTime || 0) * this.sr / 1000)));
    if (len !== c.delayL.length) {
      c.delayL = new Float32Array(len);
      c.delayR = new Float32Array(len);
      c.dIdx = 0;
    }
    this.reverb.setPattern(p.pattern || 0);
  }
  active(ch) {
    const c = this.channels.get(ch);
    return !!c && (c.revSend > 0 || c.echoSend > 0);
  }
  beginBlock(n) {
    for (const c of this.channels.values()) {
      if (!c.dryL || c.dryL.length < n) { c.dryL = new Float32Array(n); c.dryR = new Float32Array(n); }
      else { c.dryL.fill(0, 0, n); c.dryR.fill(0, 0, n); }
    }
    if (!this.revInL || this.revInL.length < n) { this.revInL = new Float32Array(n); this.revInR = new Float32Array(n); }
    else { this.revInL.fill(0, 0, n); this.revInR.fill(0, 0, n); }
  }
  // per-channel dry accumulation buffers for the current block
  dry(ch) {
    const c = this._state(ch);
    if (!c.dryL) { c.dryL = new Float32Array(512); c.dryR = new Float32Array(512); }
    return { L: c.dryL, R: c.dryR };
  }
  process(outL, outR, n) {
    let anyRev = false;
    for (const c of this.channels.values()) {
      if (!c.dryL) continue;
      // echo: per-channel feedback delay, wet added at unity
      if (c.echoSend > 0) {
        const dL = c.delayL, dR = c.delayR, len = dL.length;
        let idx = c.dIdx;
        for (let f = 0; f < n; f++) {
          const ol = dL[idx], or_ = dR[idx];
          dL[idx] = c.dryL[f] * c.echoSend + ol * c.echoFb;
          dR[idx] = c.dryR[f] * c.echoSend + or_ * c.echoFb;
          outL[f] += ol;
          outR[f] += or_;
          idx = (idx + 1) % len;
        }
        c.dIdx = idx;
      }
      if (c.revSend > 0) {
        anyRev = true;
        for (let f = 0; f < n; f++) { this.revInL[f] += c.dryL[f] * c.revSend; this.revInR[f] += c.dryR[f] * c.revSend; }
      }
    }
    if (anyRev) this.reverb.process(this.revInL, this.revInR, outL, outR, n);
  }
  reset() {
    for (const c of this.channels.values()) { c.delayL.fill(0); c.delayR.fill(0); c.dIdx = 0; }
    this.reverb.reset();
  }
}
