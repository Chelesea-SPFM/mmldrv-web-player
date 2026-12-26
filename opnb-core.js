// YM2610 (OPNB) core adapter (v30): an OPNA-class FM/SSG core
// (the same adapters as YM2608, created at clock 8000000 — the
// genuine YM2610 driver's FM/SSG register layout and FreqTbl are
// OPNA's) plus JS voices for ADPCM-A (ch 10-15) and ADPCM-B
// (ch 16), whose samples arrive pre-converted by the genuine
// load-time converter port (engine/adpcm.js; prepare.js attaches
// the payloads to the sample store). Spec: docs/OPN_OPNB.md.
//
// ADPCM-A total level (reg 0x101) and per-channel levels are
// combined LINEARLY here — gain = (total/63) * (chanVol/31) —
// because the supplied sources define only the driver's register
// values (init 63; chanVol = trunc(vol*31/127)), not the chip's
// internal level curve. The B channel's playback step follows
// deltaN directly: step = (deltaN/65536) * 55555.5 / sampleRate,
// which reproduces the driver's dFreq = 32000 * hz/baseHz.

import { decodeA, decodeB } from './adpcm.js?v=v30';

export class OPNBCore {
  constructor(fmCore, sampleRate) {
    this.fm = fmCore;
    this.sampleRate = sampleRate || 44100;
    this.aTotal = 63;
    this.aVoices = new Map(); // A ch 0..5 -> voice
    this.bVoice = null;
    this.decoded = new Map(); // file|kind -> Float32Array
  }
  get ssg() { return this.fm.ssg; }
  setVib(...args) { return this.fm.setVib(...args); }
  setFmSsgBalance(fm, ssg) { if (this.fm.setFmSsgBalance) this.fm.setFmSsgBalance(fm, ssg); }
  write(addr, data) {
    if (addr === 0x101) { this.aTotal = data & 0x3F; return; }
    this.fm.write(addr, data);
  }
  clearVoices() {
    this.aVoices.clear();
    this.bVoice = null;
  }
  _decoded(samples, file, kind) {
    const key = (file || '') + '|' + kind;
    let d = this.decoded.get(key);
    if (d) return d;
    const s = samples.get((file || '').toLowerCase());
    const payload = s && s.adpcm ? s.adpcm[kind] : null;
    if (!payload) return null;
    const i16 = kind === 'a' ? decodeA(payload.bytes) : decodeB(payload.bytes, payload.samples);
    d = new Float32Array(i16.length);
    for (let i = 0; i < i16.length; i++) d[i] = i16[i] / 32768;
    this.decoded.set(key, d);
    return d;
  }
  // Returns false when the op names a sample with no payload
  // (the worklet then reports it missing, like the SPW path).
  adpcmOp(op, samples) {
    switch (op.type) {
      case 'adpcmA': {
        const data = this._decoded(samples, op.file, 'a');
        if (!data) return false;
        this.aVoices.set(op.ch, { data, pos: 0, vol: op.vol, pan: op.pan });
        return true;
      }
      case 'adpcmAVol': {
        const v = this.aVoices.get(op.ch);
        if (v) { v.vol = op.vol; v.pan = op.pan; }
        return true;
      }
      case 'adpcmADump':
        this.aVoices.delete(op.ch);
        return true;
      case 'adpcmB': {
        const data = this._decoded(samples, op.file, 'b');
        if (!data) return false;
        this.bVoice = { data, pos: 0, deltaN: op.deltaN, vol: op.vol, pan: op.pan };
        return true;
      }
      case 'adpcmBVol':
        if (this.bVoice) this.bVoice.vol = op.vol;
        return true;
      case 'adpcmBOff':
        this.bVoice = null;
        return true;
    }
    return true;
  }
  render(outL, outR, frames) {
    this.fm.sampleRate = this.sampleRate;
    this.fm.render(outL, outR, frames);
    const sr = this.sampleRate || 44100;
    if (this.aVoices.size) {
      const step = 18500 / sr;
      const total = this.aTotal / 63;
      for (const [ch, v] of this.aVoices) {
        const g = (v.vol / 31) * total;
        const gL = g * (v.pan & 0x80 ? 1 : 0);
        const gR = g * (v.pan & 0x40 ? 1 : 0);
        let done = false;
        for (let f = 0; f < frames; f++) {
          const i = Math.floor(v.pos);
          if (i >= v.data.length - 1) { done = true; break; }
          const fr = v.pos - i;
          const s = v.data[i] + (v.data[i + 1] - v.data[i]) * fr;
          outL[f] += s * gL;
          outR[f] += s * gR;
          v.pos += step;
        }
        if (done) this.aVoices.delete(ch);
      }
    }
    const b = this.bVoice;
    if (b) {
      const step = (b.deltaN / 65536) * 55555.5 / sr;
      const g = b.vol / 255;
      const gL = g * (b.pan & 0x80 ? 1 : 0);
      const gR = g * (b.pan & 0x40 ? 1 : 0);
      let done = false;
      for (let f = 0; f < frames; f++) {
        const i = Math.floor(b.pos);
        if (i >= b.data.length - 1) { done = true; break; }
        const fr = b.pos - i;
        const s = b.data[i] + (b.data[i + 1] - b.data[i]) * fr;
        outL[f] += s * gL;
        outR[f] += s * gR;
        b.pos += step;
      }
      if (done) this.bVoice = null;
    }
  }
}
