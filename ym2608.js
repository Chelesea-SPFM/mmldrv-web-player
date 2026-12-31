// YM2608 (OPNA) driver: note events -> register write ops.
// FM ch 1-6 (part I: ch1-3 at addr 0x000+, part II: ch4-6 at addr 0x100+),
// SSG ch 7-9 (registers 0x00-0x0D). Rhythm (10-15) and ADPCM (16) are not
// used by the current test songs and are reported as unsupported.
// Clock: 7.9872 MHz. FM note pitch uses the ORIGINAL driver's
// FreqTbl (buildFreqTbl / genuine setToneNo below, PERMANENT since
// 2026-12-22): block is the raw octave index, so FM notes sound one
// octave below the MML-written pitch -- validated against the
// captured genuine register stream (key-on FNUM/block exact on ALL
// notes of both test songs, docs/SOFT_REF_EXP.md) and approved by
// the user after hearing the experiment previews. The datasheet
// formula (FNUM = freq * 144 * 2^(21-block) / clock, normalized to
// [1024, 2047]) survives only in freqToFnum, which the core adapters
// use for vibrato re-encoding (sounding pitch preserved there).
// Detune D is expressed in each chip's minimum pitch unit (manual:
// 各チップで設定できる最小単位): FNUM units for FM. For SSG the
// genuine driver adds D to the base-octave table value BEFORE the
// octave shift ((tbl + D) >> dOct), so its TP effect shrinks by
// 2^dOct -- see buildSsgFreqTbl / genuineSsgTP below and
// docs/SSG_AUDIT.md (SSG detune audit, 2026-12-22).
// SSG software envelope (E command) is emitted as a sidecar op consumed by
// the core (the real chip has no per-channel software envelope either;
// mmldrv2 implements it in its driver the same way). The SSG channels'
// L command (vibrato) is likewise a sidecar op ('ssgVib'), consumed by
// SSGCore.setVib with the same LFO model as the FM channels.

import { CARRIERS, scaleTL, glideSteps, glideToneAt, pitchEvents, tremoloSteps, arpOffsetAt, ticksPerMsAt } from './ym2151.js?v=v36';

export const OPNA_CLOCK = 7987200;
// SSG section clock on real OPNA hardware: master / 4 = 1.9968 MHz, and
// the tone period is TP = ssgClock / (16 * f). Iteration 1/2 used
// master / 2 here AND the JS SSG core toggled its output at the period
// rate (halving again), so every SSG note sounded exactly one octave
// low (measured: midi 69 -> 220 Hz, -1200 cents, both cores; the SSG
// is JS-implemented in every core path). Fixed in round-2 diagnosis:
// SSG_CLOCK is now the hardware /4 value and SSGCore toggles at twice
// the period rate so f = clock / (16 * TP) holds. Noise and hardware
// envelope rates also become hardware-true with this clock.
export const SSG_CLOCK = OPNA_CLOCK / 4;

export function freqToFnum(freq, clock = OPNA_CLOCK) {
  let block = 0;
  let fnum = Math.round(freq * 144 * Math.pow(2, 21) / clock);
  while (fnum > 2047 && block < 7) { block++; fnum = Math.round(freq * 144 * Math.pow(2, 21 - block) / clock); }
  while (fnum < 1024 && block > 0) { block--; fnum = Math.round(freq * 144 * Math.pow(2, 21 - block) / clock); }
  return { fnum: Math.max(1, Math.min(2047, fnum)), block };
}
export const midiToFreq = (m) => 440 * Math.pow(2, (m - 69) / 12);

// --- Genuine FreqTbl (MdlDrvBase::CreateFreqTbl, chipdrv/mdldrvbase.cpp) ---
// SC2_TYPE_YM2608 branch: dFreqBase = clock/2, MDLDRV_FREQ_TYPE_FNUM:
//   tbl[i] = trunc(72 * freq_i * 2^20 / dFreqBase),  i in 0..767
// (the commented-out original in the source uses 144x; the active
// code uses 72x). freq_i is one octave of 1/64-semitone steps built
// from C1 = 32.70319566257483 Hz by REPEATED multiplication by
// 2^(1/768) -- the C++ accumulates iteratively, so do the same here
// to land on identical truncation boundaries.
// MdlDrvYM2608::setToneNo then writes, for a sequencer tone number
// iReal (1/64-semitone units, our midi 24 = 0):
//   dFnum = (tbl[iReal % 768] | (iOct << 11)) + m_iDTune,
//   iOct = iReal / 768, iReal clamped to [0, 49151],
// i.e. the block is the octave index itself (o4c -> block 3 with the
// C1-based table value 618, sounding C3). Detune D is added as
// absolute FNUM units, as in the source.
export function buildFreqTbl(clock = OPNA_CLOCK) {
  const tbl = new Array(768);
  let f = 32.70319566257483; // C1, CreateFreqTbl
  const step = Math.pow(2, 1 / 768);
  for (let i = 0; i < 768; i++) {
    tbl[i] = Math.trunc(72 * f * Math.pow(2, 20) / (clock / 2));
    f *= step;
  }
  return tbl;
}

// --- Genuine SSG FreqTbl (MdlDrvBase::CreateFreqTbl, OPNA branch) ---
// m_wSsgFreqTbl[i] = trunc((clock/4) / 16 / freq_i), with freq_i the
// same iteratively built C1-based 1/64-semitone octave as buildFreqTbl.
// MdlDrvSSG::setToneNo(dCh, iTone) (the overload the sequencer's
// note-on path uses via MdlDrvYM2608) then writes:
//   dFnum = (tbl[(dTone * 64 + dPitch)] + m_iDTune) >> dOct
// with dOct = (iTone/64)/12, dTone = (iTone/64)%12, dPitch = iTone&0x3f,
// iTone in 1/64-semitone units (our midi 24 = 0). Detune D is added to
// the UNSHIFTED (base-octave) table value, so at octave dOct its effect
// on the written TP is only about D / 2^dOct -- e.g. D-10 at o5 shrinks
// to a -1 TP step. Verified against the captured genuine register
// stream: formula == actual on every aligned SSG note of HYDDRA
// M2/M5 (docs/SSG_AUDIT.md, SSG detune audit). The previous model
// (round(clock/(16*f)) + D, D applied in full at the note's own
// octave) overshot the genuine detune by up to ~10x (about +60 cents
// at M5's D-10 A4) -- that is what the user heard as SSG detune being
// far too strong once the fmgen SSG level fix made the layer audible.
export function buildSsgFreqTbl(clock = OPNA_CLOCK) {
  const tbl = new Array(768);
  let f = 32.70319566257483; // C1, CreateFreqTbl
  const step = Math.pow(2, 1 / 768);
  const ssgClock = clock / 4;
  for (let i = 0; i < 768; i++) {
    tbl[i] = Math.trunc(ssgClock / 16 / f);
    f *= step;
  }
  return tbl;
}

export function genuineSsgTP(midi, detune, tbl) {
  let iTone = Math.round((midi - 24) * 64);
  const iRealTone = iTone;
  if (iTone < 0) iTone = 0;
  if (iTone >= 49152) iTone = 49151;
  const dOct = Math.trunc(Math.trunc(iRealTone / 64) / 12);
  const dTone = Math.trunc(iTone / 64) % 12;
  const dPitch = iTone & 0x3f;
  return (tbl[dTone * 64 + dPitch] + detune) >> dOct;
}

const KEYCH = [0, 1, 2, 4, 5, 6]; // 0x28 key on/off channel codes for FM1..6

export class YM2608Driver {
  // opts (v30, for the OPN family subclasses YM2203Driver /
  // YM2610Driver in drivers/opn-family.js):
  //   clock       chip clock for CreateFreqTbl (default OPNA_CLOCK)
  //   fmCount     number of FM channels from ch 1 (default 6)
  //   ssgFirst    first SSG channel number (default 7)
  //   monoPan     FM pan is fixed centre: 0xB4 always written 0xC0
  //               (YM2203 has no pan; its driver ignores changePan)
  //   rhythmAddr  setRhythmVolume target register (0x11 on YM2608,
  //               0x101 = ADPCM-A total level on YM2610, null =
  //               no rhythm volume on YM2203)
  //   diagPrefix  diagnostics.unsupported key prefix
  //   ssgOnly     the module IS a standalone SSG (AY8910, v33):
  //               the S command's 0x27 write is dropped (the
  //               genuine MdlDrvSSG has no SE-mode register)
  constructor(moduleNo, opts = {}) {
    this.module = moduleNo;
    this.chState = new Map();
    this.clock = opts.clock ?? OPNA_CLOCK;
    this.fmCount = opts.fmCount ?? 6;
    this.ssgFirst = opts.ssgFirst ?? 7;
    this.monoPan = !!opts.monoPan;
    this.rhythmAddr = opts.rhythmAddr === undefined ? 0x11 : opts.rhythmAddr;
    this.diagPrefix = opts.diagPrefix ?? 'ym2608';
    this.ssgOnly = !!opts.ssgOnly;
    this.freqTbl = buildFreqTbl(this.clock); // genuine CreateFreqTbl (above)
    this.ssgTbl = buildSsgFreqTbl(this.clock); // genuine SSG table (above)
  }
  // MdlDrvYM2608::setRhythmVolume: reg = trunc(v * 63 / 127).
  rhythmOp(tick, value) {
    if (this.rhythmAddr === null) return null;
    return { tick, addr: this.rhythmAddr, data: Math.trunc(value * 63 / 127) };
  }
  state(ch) {
    if (!this.chState.has(ch)) this.chState.set(ch, { tone: null, toneObj: null, vol: 1, pan: 3, mixer: 1, eg: null, trem: false, spEnv: null });
    return this.chState.get(ch);
  }
  // Note end ticks bound the per-tick expansions (tone move /
  // arpeggio / volume LFO run from each key-on to the next).
  noteEnds(chan) {
    const m = new Map();
    const notes = chan.events.filter(e => e.type === 'note');
    notes.forEach((n, k) => m.set(n, k + 1 < notes.length ? notes[k + 1].tick : (chan.totalTicks ?? n.tick + n.dur)));
    return m;
  }
  fmToneOps(ops, tick, part, cho, toneObj, vol127, pan, tlMode = false, eg = null) {
    const { al, fb } = toneObj;
    const B = part ? 0x100 : 0x000;
    const lr = this.monoPan ? 0xC0 : (pan === 1 ? 0x80 : pan === 2 ? 0x40 : 0xC0);
    ops.push({ tick, addr: B + 0xB0 + cho, data: (fb << 3) | al });
    ops.push({ tick, addr: B + 0xB4 + cho, data: lr });
    // Tone rows are LOGICAL OP1..OP4; OPN register slots are ordered
    // OP1,OP3,OP2,OP4 at offsets 0,4,8,12. Row -> offset is therefore
    // [0,8,4,12]. Iteration-1 used [0,4,8,12] (linear), swapping OP2/OP3
    // in the register stream -- fixed in the iteration-2 audit.
    const regOff = [0, 8, 4, 12];
    toneObj.ops.forEach((op, oi) => {
      const [ar, dr, sr, rr, sl, tl, ks, ml, dt1, , ams] = op; // DT2 unused on OPN
      const off = regOff[oi] + cho;
      const isCarrier = CARRIERS[al].includes(oi);
      ops.push({ tick, addr: B + 0x30 + off, data: ((dt1 & 7) << 4) | ml });
      ops.push({ tick, addr: B + 0x40 + off, data: isCarrier ? scaleTL(tl, vol127, tlMode) : tl });
      ops.push({ tick, addr: B + 0x50 + off, data: (ks << 6) | ar });
      ops.push({ tick, addr: B + 0x60 + off, data: (ams << 7) | dr });
      ops.push({ tick, addr: B + 0x70 + off, data: sr });
      ops.push({ tick, addr: B + 0x80 + off, data: (sl << 4) | rr });
      // SSG-EG slot write: 0 (off) normally -- the value the
      // capture-validated stream carries at every tone change.
      // After an EG command (v26) the genuine driver never rewrites
      // these registers at tone changes, so the EG values are kept
      // here instead of being zeroed (eg[oi] maps to this slot's
      // address in setSsgEg order 0x90/0x98/0x94/0x9C).
      ops.push({ tick, addr: B + 0x90 + off, data: eg ? (eg[oi] & 0xFF) : 0 });
    });
  }
  compileChannel(chan, song, diagnostics) {
    const ops = [];
    const ch = chan.ch;
    if (ch >= 1 && ch <= this.fmCount) return this.compileFM(chan, song, ops, ch);
    if (ch >= this.ssgFirst && ch <= this.ssgFirst + 2) return this.compileSSG(chan, song, ops, ch - this.ssgFirst);
    if (diagnostics) diagnostics.unsupported[this.diagPrefix + ':ch' + ch] = (diagnostics.unsupported[this.diagPrefix + ':ch' + ch] || 0) + 1;
    return ops;
  }
  compileFM(chan, song, ops, ch) {
    const part = ch >= 4 ? 1 : 0;
    const cho = (ch - 1) % 3;
    const B = part ? 0x100 : 0x000;
    const st = this.state(ch);
    const tlMode = !!(song.flags && song.flags.tlMode);
    let masked = !!chan.maskedInit;
    const ends = this.noteEnds(chan);
    for (const ev of chan.events) {
      if (ev.type === 'mask') { masked = !!ev.value; continue; }
      if (ev.type === 'reg') {
        // v26: register events on FM channels (dropped before).
        if (ev.kind === 'raw') ops.push({ tick: ev.tick, addr: ev.addr, data: ev.value });
        else if (ev.kind === 'noisePeriod') ops.push({ tick: ev.tick, addr: 0x06, data: (ev.value ?? 0) & 0x1F }); // MdlDrvYM2608::setNoizeTone -> 0x06
        continue;
      }
      if (ev.type === 'yxx') {
        // MdlDrvYM2608::setYXXRegster implements all seven types
        // (bases 0x30/0x40/0x50/0x60/0x70/0x80/0x90 + part + cho +
        // slot offset [0,8,4,12]).
        ops.push({ tick: ev.tick, addr: B + [0x30, 0x40, 0x50, 0x60, 0x70, 0x80, 0x90][ev.ytype] + cho + [0, 8, 4, 12][ev.slot & 3], data: ev.value & 0xFF });
        continue;
      }
      if (ev.type === 'ssgEg') { st.eg = ev.values; continue; }
      if (ev.type === 'seMode') {
        // SEMODE (mmldrv.cpp -> MdlDrvYM2608::setSEMode): 0x27 is
        // 0x00 when all four values are 0, else 0xC0.
        ops.push({ tick: ev.tick, addr: 0x27, data: ev.params.every(v => v === 0) ? 0x00 : 0xC0 });
        continue;
      }
      if (ev.type === 'rhythmVol') {
        const rop = this.rhythmOp(ev.tick, ev.value); // setRhythmVolume (chip-specific register)
        if (rop) ops.push(rop);
        continue;
      }
      if (ev.type !== 'note') continue;
      if (masked) continue; // MASK: key on/off suppressed (see ym2151.js)
      const tick = ev.tick;
      const noteLen = Math.max(0, (ends.get(ev) ?? tick) - tick);
      const writePitch = (mf, atTick) => {
        // MdlDrvYM2608::setToneNo (genuine FreqTbl, see buildFreqTbl):
        // 1/64-semitone table lookup, block = octave index, detune
        // added as absolute FNUM units. Glide intermediates go
        // through the same table at 1/64-semitone resolution.
        let iReal = Math.round((mf - 24) * 64);
        if (iReal < 0) iReal = 0;
        if (iReal >= 49152) iReal = 49151;
        const iOct = Math.floor(iReal / 768);
        const dFnum = (this.freqTbl[iReal % 768] | (iOct << 11)) + (ev.detune || 0);
        ops.push({ tick: atTick, addr: B + 0xA4 + cho, data: (dFnum >> 8) & 0xFF });
        ops.push({ tick: atTick, addr: B + 0xA0 + cho, data: dFnum & 0xFF });
      };
      if (ev.glideFrom !== null && ev.glideFrom !== undefined) {
        // portamento: the genuine sequencer model (see glideSteps
        // in ym2151.js) -- per-tick 1/64-semitone integer steps over
        // the group's own length; TONE_POL (no tie-out) divides by
        // the group's GATE, which overshoots past the start pitch
        // when gate < length. Tie-in hold (X&{...}) as in ym2151.js.
        const gs = glideSteps(ev);
        if (gs.delay > 0) writePitch(gs.start64 / 64, tick);
        writePitch(gs.start64 / 64, tick + gs.delay);
        for (const s of gs.steps) writePitch(s.tone64 / 64, tick + gs.delay + s.dt);
        if (ev.arp) { // arpeggio over the glide (see ym2151.js)
          let lastOff = arpOffsetAt(ev.arp, 0, ticksPerMsAt(song, ev.tick));
          for (let t = 1; t < noteLen; t++) {
            const off = arpOffsetAt(ev.arp, t, ticksPerMsAt(song, ev.tick));
            if (off === lastOff) continue;
            lastOff = off;
            const gt = t - gs.delay;
            writePitch(((gt < 0 ? gs.start64 : glideToneAt(ev, gt)) + off) / 64, tick + t);
          }
        }
      }
      const toneObj = ev.tone !== null && ev.tone !== undefined ? song.tones[ev.tone] : null;
      const vol127 = ev.vol127 ?? 127;
      if (toneObj && (st.tone !== ev.tone || st.vol !== vol127 || st.pan !== ev.pan || st.trem)) {
        ops.push({ tick, addr: 0x28, data: KEYCH[ch - 1] }); // key off
        this.fmToneOps(ops, tick, part, cho, toneObj, vol127, ev.pan, tlMode, st.eg);
        st.tone = ev.tone; st.toneObj = toneObj;
      }
      st.vol = vol127; st.pan = ev.pan;
      if (ev.glideFrom === null || ev.glideFrom === undefined) {
        const pe = pitchEvents(ev, noteLen, ticksPerMsAt(song, ev.tick));
        if (pe) {
          writePitch(pe.start64 / 64, tick);
          for (const s of pe.steps) writePitch(s.tone64 / 64, tick + s.dt);
        } else writePitch(ev.midi, tick);
      }
      // Volume LFO (L type != 1): carrier TL rewrites, as on the
      // YM2151 (see ym2151.js).
      const trem = tremoloSteps(ev, noteLen, ticksPerMsAt(song, ev.tick));
      const tremTone = toneObj || st.toneObj;
      if (trem && tremTone) {
        for (const s of trem) {
          const v = Math.max(0, Math.min(127, vol127 + s.offset));
          tremTone.ops.forEach((op, oi) => {
            if (!CARRIERS[tremTone.al].includes(oi)) return;
            ops.push({ tick: tick + s.dt, addr: B + 0x40 + [0, 8, 4, 12][oi] + cho, data: scaleTL(op[5], v, tlMode) });
          });
        }
        st.trem = true;
      } else st.trem = false;
      if (ev.lfo && ev.lfo.type === 1) {
        const [start, depth, speed, , rise] = ev.lfo.params;
        ops.push({ tick, type: 'vib', ch, depthSt: (depth || 0) / 64, rateHz: speed || 0, delayTicks: start || 0, riseSteps: rise || 0 });
      } else ops.push({ tick, type: 'vib', ch, depthSt: 0, rateHz: 0, delayTicks: 0, riseSteps: 0 });
      ops.push({ tick, addr: 0x28, data: 0xF0 | KEYCH[ch - 1] }); // key on all slots
      ops.push({ tick: tick + Math.max(1, Math.round(ev.gate)), addr: 0x28, data: KEYCH[ch - 1] }); // key off
      // v36: tie state steps -- the genuine sequencer's setVolume /
      // changePan on the sounding note (stream commands between
      // tie segments; see compiler.js stateSteps): carrier TL
      // rewrites and a pan-register write at each segment
      // boundary, no key off/on. Mirrors the tremolo path's TL
      // rewrites and fmToneOps' pan value.
      if (ev.stateSteps) {
        const stepTone = toneObj || st.toneObj;
        let appliedVol = vol127, appliedPan = ev.pan;
        for (const s of ev.stateSteps) {
          if (stepTone && s.vol127 !== appliedVol) {
            stepTone.ops.forEach((op, oi) => {
              if (!CARRIERS[stepTone.al].includes(oi)) return;
              ops.push({ tick: tick + s.dt, addr: B + 0x40 + [0, 8, 4, 12][oi] + cho, data: scaleTL(op[5], s.vol127, tlMode) });
            });
            appliedVol = s.vol127;
          }
          if (s.pan !== appliedPan) {
            ops.push({ tick: tick + s.dt, addr: B + 0xB4 + cho, data: this.monoPan ? 0xC0 : (s.pan === 1 ? 0x80 : s.pan === 2 ? 0x40 : 0xC0) });
            appliedPan = s.pan;
          }
        }
      }
    }
    return ops;
  }
  compileSSG(chan, song, ops, ssgCh) { // ssgCh 0..2
    const st = this.state(chan.ch);
    const periodAddrF = 0x00 + ssgCh * 2, periodAddrC = 0x01 + ssgCh * 2, volAddr = 0x08 + ssgCh;
    let masked = !!chan.maskedInit;
    const ends = this.noteEnds(chan);
    for (const ev of chan.events) {
      if (ev.type === 'mask') { masked = !!ev.value; continue; }
      if (ev.type === 'reg') {
        if (ev.kind === 'noisePeriod') ops.push({ tick: ev.tick, addr: 0x06, data: ev.value & 0x1F });
        else if (ev.kind === 'ssgMixer') st.mixer = ev.value;
        else if (ev.kind === 'raw') ops.push({ tick: ev.tick, addr: ev.addr, data: ev.value });
        continue;
      }
      if (ev.type === 'spEnv') {
        st.spEnv = ev.mode > 0 ? ev : null;
        // ES mode 1 (hardware envelope): setSpEnv writes the
        // envelope period registers immediately (0x0B = p1 & 0xFF,
        // 0x0C = p1 >> 8); the shape/volume writes happen at the
        // next key-on (see the note branch). Mode 2 stores a
        // fixed software envelope and writes NO registers here
        // (v34 R19); mode 3 likewise takes effect at key-on.
        if (ev.mode === 1) {
          ops.push({ tick: ev.tick, addr: 0x0B, data: ev.p1 & 0xFF });
          ops.push({ tick: ev.tick, addr: 0x0C, data: (ev.p1 >> 8) & 0xFF });
        }
        continue;
      }
      if (ev.type === 'seMode') {
        // On a standalone SSG module the genuine MdlDrvSSG has no
        // 0x27 register to write (v33); on the OPN family the write
        // targets the host chip's ch3-mode register as before.
        if (!this.ssgOnly) ops.push({ tick: ev.tick, addr: 0x27, data: ev.params.every(v => v === 0) ? 0x00 : 0xC0 });
        continue;
      }
      if (ev.type === 'rhythmVol') {
        const rop = this.rhythmOp(ev.tick, ev.value);
        if (rop) ops.push(rop);
        continue;
      }
      if (ev.type !== 'note') continue;
      if (masked) continue; // MASK: key on/off suppressed (see ym2151.js)
      const tick = ev.tick;
      const noteLen = Math.max(0, (ends.get(ev) ?? tick) - tick);
      // Pitch + detune per the genuine driver (MdlDrvSSG::setToneNo):
      // TP = (SsgFreqTbl[idx] + D) >> dOct. D is added BEFORE the
      // octave shift, so its effect on the written TP is scaled by
      // 1/2^dOct (see buildSsgFreqTbl above). The earlier model
      // (round(clock/(16*f)) + D, full D at the note's octave) was
      // adopted from a 2026-12-21 acoustic audit whose decisive
      // anchor (a 513.538 Hz peak attributed to an M5 D-10 B4) does
      // not survive the register-level evidence: the captured genuine
      // stream writes TP 251 (+11.6 cents) for that note, and the
      // genuine formula reproduces EVERY aligned SSG note-on value
      // in the capture exactly, while the full-D model is off by up
      // to 10 TP (about +60 cents at D-10). See docs/SSG_AUDIT.md
      // (SSG detune audit, 2026-12-22), which supersedes the SSG
      // part of the 2026-12-21 HYDDRA detune audit.
      const writeTP = (mf, atTick) => {
        let v = genuineSsgTP(mf, ev.detune, this.ssgTbl);
        v = Math.max(1, Math.min(0xFFF, v));
        ops.push({ tick: atTick, addr: periodAddrF, data: v & 0xFF });
        ops.push({ tick: atTick, addr: periodAddrC, data: (v >> 8) & 0x0F });
        return v;
      };
      let tp = genuineSsgTP(ev.midi, ev.detune, this.ssgTbl);
      tp = Math.max(1, Math.min(0xFFF, tp));
      // mixer: tone enable (bit=0) / noise enable per st.mixer (1=tone, 2=noise, 3=both)
      ops.push({ tick, type: 'ssgMixerCh', ch: ssgCh, mode: st.mixer });
      // Pitch: plain note, or the v26 per-tick path (tone move /
      // arpeggio / auto-portamento). Glide groups keep the
      // long-standing single-TP write (unchanged behavior).
      if (ev.glideFrom !== null && ev.glideFrom !== undefined) {
        ops.push({ tick, addr: periodAddrF, data: tp & 0xFF });
        ops.push({ tick, addr: periodAddrC, data: (tp >> 8) & 0x0F });
      } else {
        const pe = pitchEvents(ev, noteLen, ticksPerMsAt(song, ev.tick));
        if (pe) {
          writeTP(pe.start64 / 64, tick);
          for (const s of pe.steps) writeTP(s.tone64 / 64, tick + s.dt);
        } else {
          ops.push({ tick, addr: periodAddrF, data: tp & 0xFF });
          ops.push({ tick, addr: periodAddrC, data: (tp >> 8) & 0x0F });
        }
      }
      // SSG volume register per the original driver
      // (chipdrv/mdldrvSSG.cpp setVolume): trunc(15 * iVolume *
      // MasterVolume / (127*127)) with MasterVolume = 127, where
      // iVolume for an SSG channel is the NON-FM conversion
      // trunc(v*127/15) for v notes (raw value for V notes) -- the
      // compiler's ev.vol127 is the FM (VOL_TBL) value, so the SSG
      // value is recomputed here from the note's v step. The old
      // round(ev.vol*15) read one step hot (v12 -> 12, source -> 11).
      const ssgVol127 = ev.vStep !== null && ev.vStep !== undefined ? Math.trunc(ev.vStep * 127 / 15) : (ev.vol127 ?? 127);
      const vol4 = Math.trunc(15 * ssgVol127 / 127);
      const sp = ev.spEnv;
      // v36: tie state steps (compiler stateSteps) -- the genuine
      // sequencer's setVolume on the sounding note. While a soft
      // envelope owns the volume, setVolume only updates the
      // m_iVolume the envelope scales (an ssgEnvVol sidecar; the
      // register itself is not written, exactly as in
      // MdlDrvSSG::setVolume); with the envelope off it writes the
      // volume register directly (the else branch below).
      const stepVol127 = (s) => s.vStep !== null && s.vStep !== undefined ? Math.trunc(s.vStep * 127 / 15) : (s.vol127 ?? 127);
      const pushEnvVolSteps = () => {
        if (ev.stateSteps) for (const s of ev.stateSteps)
          ops.push({ tick: tick + s.dt, type: 'ssgEnvVol', ch: ssgCh, vol127: stepVol127(s) });
      };
      if (sp && (sp.mode === 1 || sp.mode === 3)) {
        // ES hardware envelope at key-on (MdlDrvSSG::onKey):
        // shape register 0x0D = (type % 8) + 8; the volume register
        // selects the hardware envelope (mode 1 keeps the channel
        // volume in the low bits, mode 3 writes 0x1F).
        ops.push({ tick, type: 'ssgEnv', ch: ssgCh, env: null });
        ops.push({ tick, addr: 0x0D, data: ((sp.typ % 8) + 8) & 0xFF });
        ops.push({ tick, addr: volAddr, data: sp.mode === 1 ? (0x10 | vol4) : 0x1F });
      } else if (sp && sp.mode === 2) {
        // ES mode 2 (v34 R19, MdlDrvSSG::setSpEnvelope/ssgEnv):
        // a FIXED software envelope (AR31 DR64 SL=p2 SR127 RR15)
        // runs on the same soft-envelope machine as mode 0, so
        // the note takes the ssgEnv path with those parameters.
        // onKey then adds the drum-synth writes (after setToneNo,
        // so type 0's TP = 0 overrides the note's period):
        //   type 0 (bass-drum-like): mixer tone-only, TP = 0,
        //     shape 0x0D = 0x08, volume register 0x1F (the env
        //     machine takes the register over from the next step);
        //   type 1 (snare-like): mixer tone-only, noise period
        //     0x06 = p3; the sp sub-machine (1 ms axis) switches
        //     the mixer to noise-only ~p1 ms later and sweeps
        //     0x06 from p3-1 down to 0 at 1/ms starting
        //     ~p1+p4 ms -- precomputed here as timed ops at the
        //     note's tempo (a sweep overrunning the gate or the
        //     next note is an approximation; the genuine machine
        //     would be retriggered by the next key-on anyway);
        //   type >= 2: the fixed envelope only.
        // offKey writes volume 0 -- the shared gate op below.
        ops.push({ tick, type: 'ssgEnv', ch: ssgCh, env: [31, 64, sp.p2, 127, 15], vol127: ssgVol127, gateTicks: Math.round(ev.gate) });
        pushEnvVolSteps(); // the fixed soft envelope reads m_iVolume live, as in the genuine driver
        if (sp.typ === 0) {
          ops.push({ tick, type: 'ssgMixerCh', ch: ssgCh, mode: 1 });
          ops.push({ tick, addr: periodAddrF, data: 0 });
          ops.push({ tick, addr: periodAddrC, data: 0 });
          ops.push({ tick, addr: 0x0D, data: 0x08 });
          ops.push({ tick, addr: volAddr, data: 0x1F });
        } else if (sp.typ === 1) {
          ops.push({ tick, type: 'ssgMixerCh', ch: ssgCh, mode: 1 });
          ops.push({ tick, addr: 0x06, data: sp.p3 & 0x1F });
          const tpm = ticksPerMsAt(song, tick);
          const msTick = (ms) => tick + Math.round(ms * tpm);
          ops.push({ tick: msTick(sp.p1), type: 'ssgMixerCh', ch: ssgCh, mode: 2 });
          for (let j = 0; j < sp.p3; j++)
            ops.push({ tick: msTick(sp.p1 + sp.p4 + j), addr: 0x06, data: (sp.p3 - 1 - j) & 0x1F });
        }
      } else if (ev.env && ev.env.some(v => v !== 0)) {
        const envOp = { tick, type: 'ssgEnv', ch: ssgCh, env: ev.env, vol127: ssgVol127, gateTicks: Math.round(ev.gate) };
        if (ev.envInt !== undefined) envOp.envInt = ev.envInt; // ESP (v26)
        ops.push(envOp);
        ops.push({ tick, addr: volAddr, data: 0 }); // env drives volume; start silent
        pushEnvVolSteps();
      } else {
        ops.push({ tick, type: 'ssgEnv', ch: ssgCh, env: null });
        ops.push({ tick, addr: volAddr, data: vol4 });
        // Volume LFO (L type != 1): setVolume calls land directly
        // on the volume register (suppressed while an envelope --
        // soft or hardware -- owns the volume, as in the genuine
        // driver).
        const trem = tremoloSteps(ev, noteLen, ticksPerMsAt(song, ev.tick));
        if (trem) for (const s of trem) {
          const v = Math.max(0, Math.min(127, ssgVol127 + s.offset));
          ops.push({ tick: tick + s.dt, addr: volAddr, data: Math.trunc(15 * v / 127) });
        }
        // v36: tie state steps with the envelope off -- setVolume
        // writes the register at each segment boundary.
        if (ev.stateSteps) for (const s of ev.stateSteps)
          ops.push({ tick: tick + s.dt, addr: volAddr, data: Math.trunc(15 * stepVol127(s) / 127) });
      }
      ops.push({ tick: tick + Math.max(1, Math.round(ev.gate)), addr: volAddr, data: 0 });
      if (ev.lfo && ev.lfo.type === 1) {
        const [start, depth, speed, , rise] = ev.lfo.params;
        ops.push({ tick, type: 'ssgVib', ch: ssgCh, depthSt: (depth || 0) / 64, rateHz: speed || 0, delayTicks: start || 0, riseSteps: rise || 0, basePeriod: tp });
      } else ops.push({ tick, type: 'ssgVib', ch: ssgCh, depthSt: 0, rateHz: 0, delayTicks: 0, riseSteps: 0, basePeriod: tp });
      // (the zero op mirrors compileFM: every note sets or clears the
      // channel's software vibrato, so an L0 section cannot inherit a
      // stale LFO from an earlier L1 note)
    }
    return ops;
  }
}
