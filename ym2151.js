// YM2151 (OPM) driver: note events -> register write ops.
// Register map per YM2151 datasheet. Clock: 3.579545 MHz (standard).
// KC note code (REAL chip encoding, measured exhaustively against
// ymfm by FFT sweep of all 16 codes): the OPM table is irregular --
//   C#=0, D=1, D#=2, E=3, F=5, F#=6, G=7, G#=9, A=10, A#=11, B=13,
//   C=14 (of the NEXT octave field); codes 4/8/12 duplicate E/G/A#.
//   midi 69 (A4) -> KC 0x4A -> exactly 440.0 Hz; midi 60 -> KC 0x3E.
//   Iteration 1/2 used code = C#=0..C=11 (semitone-linear). The JS core
//   decoded KC with the inverse of the same wrong table, so the JS
//   path sounded at the right pitch and the bug stayed hidden; on the
//   real-semantics ymfm core EVERY YM2151 note came out a whole tone
//   (2 semitones) flat -- a main cause of "HYDDRA ymfm sounds totally
//   wrong" (see WORKLOG, HYDDRA ymfm diagnosis).
// KF: 1/64 semitone. Detune command D is treated as KF units (documented assumption).
// Volume is applied by scaling carrier-operator TL (standard MML-driver method).
//
// PITCH CONVENTION (PERMANENT since 2026-12-22): the driver does NOT
// use midiToKCKF below. Note pitch goes through genuineKCKF, a direct
// port of MdlDrvYM2151::setToneNo from the original mmldrv2 source:
// every note sounds one octave below the MML-written pitch, with the
// chip-clock compensation folded in. This was validated against the
// captured genuine register stream (key-on KC/KF exact on ALL notes
// of both test songs, docs/SOFT_REF_EXP.md) and approved by the user
// after hearing the experiment previews (2026-12-22). midiToKCKF is
// kept only because the core adapters (fmgen-core.js / ymfm-core.js)
// use it as the encode half of their vibrato decode/encode pair,
// where only self-consistency matters.

export const OPM_CLOCK = 3579545;
// Carrier operators per algorithm, in LOGICAL tone-row order.
// OPN (YM2608): rows are OP1,OP2,OP3,OP4. Alg4 = (OP1->OP2)+(OP3->OP4).
export const CARRIERS = [
  [3], [3], [3], [3], [1, 3], [1, 2, 3], [1, 2, 3], [0, 1, 2, 3],
];
// OPM (YM2151): the volume-carrier mask of the ORIGINAL mmldrv2
// driver (chipdrv/mdldrvYM2151.cpp, m_bVolMask) is IDENTICAL to the
// OPN one: AL0-3 -> OP4, AL4 -> OP2+OP4, AL5/6 -> OP2+OP3+OP4,
// AL7 -> all. fmgen's Channel4::Calc agrees (ALG4 outputs op[1] and
// op[3] = logical OP2/OP4 on both chips). An iteration-2 audit had
// changed OPM ALG4 to [2,3] from datasheet algorithm diagrams; that
// disagreed with both the original driver and fmgen, and left @19
// (HYDDRA EP, ALG4) with the wrong carrier scaled on M1/M4.
// Reverted to the source mask 2026-12-21 (docs/SRC_TRUTH.md).
export const OPM_CARRIERS = CARRIERS;
// Tone rows are LOGICAL order (OP1,OP2,OP3,OP4), but the chip's register
// slots are ordered OP1,OP3,OP2,OP4 (OPM: M1,C1,M2,C2). Row -> slot offset
// must therefore swap rows 2 and 3. Iteration-1 wrote rows linearly to
// slots, which swapped OP2/OP3 parameters in the register stream -- a
// major tone bug found in the iteration-2 audit (evidence: YM2608 Tone
// Editor register-order table; mucomDotNET CONVERTopm swaps op indexes
// 1 and 2 when packing OPM registers).

// pitch class (C=0..B=11) -> OPM KC note code; C is -2, i.e. code 14
// with the octave field decremented.
const KC_CODE = [-2, 0, 1, 2, 3, 5, 6, 7, 9, 10, 11, 13];
export function midiToKCKF(midiFloat) {
  let m = Math.round(midiFloat);
  let kf = Math.round((midiFloat - m) * 64);
  if (kf < 0) { kf += 64; m -= 1; }
  if (kf >= 64) { kf -= 64; m += 1; }
  const s = ((m % 12) + 12) % 12;
  let oct = Math.floor(m / 12) - 1;
  let code = KC_CODE[s];
  if (code < 0) { code += 16; oct -= 1; }
  oct = Math.max(0, Math.min(7, oct));
  return { kc: (oct << 4) | code, kf: kf << 2 }; // KF register: value in bits 7-2
}

// --- Genuine setToneNo (MdlDrvYM2151::setToneNo, chipdrv/mdldrvYM2151.cpp) ---
// The sequencer's tone number is in 1/64-semitone units with C1 = 0
// (our midi 24 = 0). setToneNo adds the channel detune (D, in the
// same 1/64 units), subtracts (m_iToneOffset + 64), clamps at 0, then
// splits the result into octave / tone class / 1/64 fraction and
// encodes it with the driver's own fnum table
// {0,1,2,4,5,6,8,9,10,12,13,14} (C..B):
//   iFNum = (((dOctNo << 4) | fnum[dToneNo]) << 6) | (iFnumTone & 0x3f)
//   KC = iFNum >> 6, KF = (iFNum & 0x3f) << 2.
// m_iToneOffset is set in initialize() from the chip's reported
// clock: trunc(768 * log2(clock / 3.579545 MHz)) = 123 for a 4 MHz
// chip, 0 for 3.579545 MHz. Net effect at either clock: notes sound
// exactly one octave below the written pitch (the 4 MHz chip's
// +1.92-semitone clock difference is cancelled inside KC/KF).
const FNUM_YM2151 = [0, 1, 2, 4, 5, 6, 8, 9, 10, 12, 13, 14];
export function toneOffsetForClock(clock) {
  return Math.trunc(768 * Math.log2(clock / OPM_CLOCK));
}
export function genuineKCKF(midiFloat, detune, toneOffset) {
  let iFnumTone = Math.round((midiFloat - 24) * 64 + (detune || 0));
  iFnumTone -= (toneOffset + 64);
  if (iFnumTone < 0) iFnumTone = 0;
  const semi = Math.floor(iFnumTone / 64);
  const dToneNo = semi % 12;
  const dOctNo = Math.floor(semi / 12);
  const iFNum = (((dOctNo << 4) | FNUM_YM2151[dToneNo]) << 6) | (iFnumTone & 0x3f);
  return { kc: (iFNum >> 6) & 0xFF, kf: (iFNum & 0x3f) << 2 };
}

// --- Genuine sequencer portamento ({} groups) ---
// Source: mmldrv2src chipdrv/mmldrv.cpp -- the original compiler
// (mmlparser.cpp poltaParse) emits a {} group as ONE command:
// TONE_POL, or TONE_POL_REP when '&' follows the brace. Per driver
// tick the sequencer (MmlDrv::drive + the tone block of
// MmlDrv::tick) computes, in 1/64-semitone INTEGER arithmetic (C
// division truncates toward zero), writing the pitch only when the
// value changes:
//   iTone = iToneStart + trunc(iDiff * elapsed / denom)
//   TONE_POL_REP: denom = L (the group's own length), elapsed = t+1
//   TONE_POL:     denom = G (the group's GATE, gateOf(L)),
//                 elapsed = G - L + 1 + t
// (t = ticks since the group started). With G < L the elapsed starts
// negative, so the pitch first jumps to the FAR side of the start
// pitch (overshoot), crosses the start pitch when elapsed crosses 0,
// and reaches the target exactly on the group's last tick. This is
// not a theory: the captured genuine register stream shows it
// verbatim (HYDDRA M1 ch2, q6: start 1668, first slide value
// 1913 = start + trunc(-768 * (72-96+1) / 72) = start + 245, then
// steps of -768/72 down through the start pitch to start-768;
// docs/WORKLOG 2026-12-22 bend re-audit). The earlier float model
// (linear sweep over the start length) matched only when G == L and
// lagged the genuine values by one step even then; SRC_TRUTH sec.7
// had documented the gate formula but deferred it -- the capture
// evidence now settles it in favour of the formula.
// glideSteps(ev) -> { delay, L, start64, steps: [{dt, tone64}] }:
// the portamento writes of one glide event (the caller still emits
// the start-pitch writes: at the event tick for a tied-in REP note,
// and at tick+delay for the group's own setTone(start)).
export function glideSteps(ev) {
  const delay = Math.max(0, Math.min(ev.glideDelayTicks || 0, Math.max(0, ev.dur - 1)));
  const L = Math.max(1, Math.min(ev.glideTicks ?? ev.dur, ev.dur - delay));
  const hasTieOut = ev.tieOut === true || ev.dur > delay + L;
  const G = hasTieOut ? L : Math.max(1, (ev.gate ?? (delay + L)) - delay);
  const start64 = Math.round((ev.glideFrom ?? ev.midi) * 64);
  const diff64 = Math.round((ev.midi - (ev.glideFrom ?? ev.midi)) * 64);
  const steps = [];
  if (diff64 !== 0) {
    let last = start64;
    for (let t = 0; t < L; t++) {
      const e = hasTieOut ? t + 1 : (G - L + 1 + t);
      const v = start64 + Math.trunc(diff64 * e / (hasTieOut ? L : G));
      if (v !== last) { steps.push({ dt: t, tone64: v }); last = v; }
    }
  }
  return { delay, L, start64, steps };
}

export function scaleTL(tl, vol127) {
  // SOURCE TRUTH (mmldrv2src chipdrv/mdldrvYM2151.cpp + mdldrvYM2608.cpp,
  // identical formula in both): a carrier's TL register is
  //   127 - trunc((127 - TL) * iVolume * MasterVolume / (127 * 127))
  // i.e. the (127-TL) headroom is scaled LINEARLY by the player's
  // 0..127 volume. MasterVolume = MasterBase(127) * ModuleVolume(127)
  // / 127 = 127 for both test songs (no mv / |TL), so this reduces to
  // 127 - trunc((127-TL) * vol127 / 127). vol127 is the player's
  // iVolume (VOL_TBL lookup for v, raw value for V -- see compiler.js).
  // This replaces the iteration-1/2 dB-step assumption
  // (offset = round(-20*log10(vol)/0.75)), which left mid-volume
  // carriers too loud: @6 OP4 (TL 2) at v12 now gives TL 10, not 5.
  // See docs/SRC_TRUTH.md.
  const v = Math.max(0, Math.min(127, Math.round(vol127 ?? 127)));
  return Math.max(0, Math.min(127, 127 - Math.trunc((127 - tl) * v / 127)));
}

export class YM2151Driver {
  constructor(moduleNo, clock = OPM_CLOCK) {
    this.module = moduleNo;
    this.clock = clock;
    // m_iToneOffset of the original driver, from the chip clock
    // (genuine Internal slots: first YM2151 module = 4 MHz -> 123,
    // further modules = 3.579545 MHz -> 0; assigned in song-builder).
    this.toneOffset = toneOffsetForClock(clock);
    this.chState = new Map();
  }
  state(ch) {
    if (!this.chState.has(ch)) this.chState.set(ch, { tone: null, toneObj: null, vol: 1, pan: 3, kc: 0, kf: 0 });
    return this.chState.get(ch);
  }
  toneOps(ops, tick, ch, toneObj, vol127, pan) {
    const base = ch - 1; // register channel offset 0..7
    const { al, fb } = toneObj;
    // Manual: p1 = L, p2 = R, p3 = center. YM2151 reg 0x20 bit order is
    // bit7 = R, bit6 = L (OPPOSITE of OPNA's 0xB4, where bit7 = L --
    // verified against the ymfm register maps in round-2 diagnosis;
    // do not "unify" them). So p1 -> 0x40, p2 -> 0x80 is correct here.
    // The actual round-2 pan bug was different: toneOps read the pan
    // from channel state BEFORE the current note's pan was stored, so
    // the first note of every channel always came out centered and
    // every pan change lagged one tone re-send. The pan is now passed
    // in from the note event.
    const panBits = { 1: 0x40, 2: 0x80, 3: 0xC0 }[pan] ?? 0xC0;
    ops.push({ tick, addr: 0x20 + base, data: panBits | (fb << 3) | al });
    const opOff = [0x00, 0x10, 0x08, 0x18]; // row(OP1,OP2,OP3,OP4) -> slot(M1,C1,M2,C2) offsets
    toneObj.ops.forEach((op, oi) => {
      const [ar, dr, sr, rr, sl, tl, ks, ml, dt1, dt2, ams] = op;
      const off = opOff[oi] + base;
      const isCarrier = OPM_CARRIERS[al].includes(oi);
      ops.push({ tick, addr: 0x40 + off, data: (dt1 << 4) | ml });
      ops.push({ tick, addr: 0x60 + off, data: isCarrier ? scaleTL(tl, vol127) : tl });
      ops.push({ tick, addr: 0x80 + off, data: (ks << 6) | ar });
      ops.push({ tick, addr: 0xA0 + off, data: (ams << 7) | dr });
      ops.push({ tick, addr: 0xC0 + off, data: (dt2 << 6) | sr });
      ops.push({ tick, addr: 0xE0 + off, data: (sl << 4) | rr });
    });
  }
  compileChannel(chan, song) {
    const ops = [];
    const ch = chan.ch;
    if (ch < 1 || ch > 8) return ops;
    const st = this.state(ch);
    for (const ev of chan.events) {
      if (ev.type === 'reg') continue; // w (noise) etc: handled below if needed
      if (ev.type !== 'note') continue;
      const tick = ev.tick;
      // glide (portamento): the genuine sequencer model -- see
      // glideSteps above. The slide spans the group's own length
      // (ev.glideTicks, the START note's length), NOT the tie-merged
      // event duration; a tied-in note (X&{...}) first sounds at the
      // start pitch for ev.glideDelayTicks (the REP pre-note's own
      // pitch write at the event tick, then the group's setTone
      // (start) at tick+delay), and the per-tick portamento writes
      // follow, reaching the target on the group's last tick.
      if (ev.glideFrom !== null && ev.glideFrom !== undefined) {
        const gs = glideSteps(ev);
        const writePitch64 = (v64, atTick) => {
          const { kc, kf } = genuineKCKF(v64 / 64, ev.detune, this.toneOffset);
          ops.push({ tick: atTick, addr: 0x28 + (ch - 1), data: kc });
          ops.push({ tick: atTick, addr: 0x30 + (ch - 1), data: kf });
        };
        if (gs.delay > 0) writePitch64(gs.start64, tick);
        writePitch64(gs.start64, tick + gs.delay);
        for (const s of gs.steps) writePitch64(s.tone64, tick + gs.delay + s.dt);
      }
      const toneObj = ev.tone !== null && ev.tone !== undefined ? song.tones[ev.tone] : null;
      const vol127 = ev.vol127 ?? 127;
      const needTone = toneObj && (st.tone !== ev.tone || st.vol !== vol127 || st.pan !== ev.pan);
      if (toneObj && needTone) {
        ops.push({ tick, addr: 0x08, data: 0x00 | (ch - 1) }); // key off before tone change
        this.toneOps(ops, tick, ch, toneObj, vol127, ev.pan);
        st.tone = ev.tone; st.toneObj = toneObj;
      }
      st.vol = vol127; st.pan = ev.pan;
      if (ev.glideFrom === null || ev.glideFrom === undefined) {
        const { kc, kf } = genuineKCKF(ev.midi, ev.detune, this.toneOffset);
        ops.push({ tick, addr: 0x28 + (ch - 1), data: kc });
        ops.push({ tick, addr: 0x30 + (ch - 1), data: kf });
      }
      if (ev.lfo && ev.lfo.type === 1) {
        const [start, depth, speed, , rise] = ev.lfo.params;
        ops.push({ tick, type: 'vib', ch, depthSt: (depth || 0) / 64, rateHz: speed || 0, delayTicks: start || 0, riseSteps: rise || 0 });
      } else {
        ops.push({ tick, type: 'vib', ch, depthSt: 0, rateHz: 0, delayTicks: 0, riseSteps: 0 });
      }
      ops.push({ tick, addr: 0x08, data: 0x78 | (ch - 1) }); // key on (all slots)
      ops.push({ tick: tick + Math.max(1, Math.round(ev.gate)), addr: 0x08, data: 0x00 | (ch - 1) }); // key off
    }
    return ops;
  }
}
