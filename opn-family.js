// YM2203 (OPN) and YM2610 (OPNB) drivers (v30) — subclasses of
// the YM2608 driver, following the genuine chip drivers
// (mmldrv2src chipdrv/mdldrvYM2203.cpp / mdldrvYM2610.cpp).
// Spec summary: docs/OPN_OPNB.md.
//
// YM2203: FM ch 1-3 are register-identical to OPNA part I, SSG
// ch 4-6 delegate to MdlDrvSSG. Clocking (CORRECTED in v32 — the
// v30 model below was disproved by a genuine register capture):
// SCCI2 has NO native YM2203 device; getSoundChip(YM2203,
// 3993600) returns a YM2608 device (infoClock 7987200) whose
// getSoundChipClock() reports 3993600 (the device's declared
// YM2203-compatible clock). The genuine driver therefore builds
// its tables from 3993600 (CreateFreqTbl YM2203 branch:
// dFreqBase = clock, dSsgFreq = clock/2) — numerically identical
// to the shared OPNA tables built at 7987200 (base = clock/2,
// SSG = clock/4) — while the substitute device itself renders at
// 7987200 (SSG 1996800). Captured genuine values for o4c: FM
// FNUM 618 / block 3, SSG TP 477 — exactly the 7987200 tables.
// v30 instead modelled a physical YM2203 at 3579545 (tables at
// 7159090, core at 7159090/1789772.5): note pitches still came
// out right (table and core scaled together), but every
// clock-derived rate that does NOT cancel — FM envelope/LFO
// rates, SSG noise period, ES mode-1 hardware-envelope period —
// ran x0.8963 slow (7987200 basis). Running the shared tables
// and the core at 7987200 reproduces the genuine device exactly.
// Pan is a no-op (the chip is mono): fmToneOps writes 0xB4 =
// 0xC0 so the OPNA core used for playback enables both outputs.
// No rhythm registers.
//
// YM2610: FM ch 1-6 and SSG ch 7-9 are exactly OPNA (clock
// 8000000 — the driver's FreqTbl branch matches the shared tables
// at that clock). The differences live on ch 10-16:
//   ch 10-15 ADPCM-A ("rhythm" in the driver): P samples with
//     bank 1, converted at load to ADPCM-A (18500 Hz). Notes have
//     no pitch (setToneNo does nothing); volume reg 0x108+ch holds
//     pan bits (0x80/0x40) + volume (trunc(vol * 31 / 127)); the
//     key trigger is the 0x100 mask written by rhythmControl() and
//     the note end is a dump (0x100 | 0x80). The R command writes
//     the total level 0x101 = trunc(v * 63 / 127). The RP command
//     (module-wide m_bPart, R03/v34) suppresses key-on for A
//     channels whose bit 1<<(ch-10) is clear while it is nonzero.
//   ch 16 ADPCM-B: P samples with bank 0, converted at load to
//     ADPCM-B (32000 Hz). deltaN is computed at key-on ONLY
//     (setToneNo merely stores the tone; mid-note pitch moves
//     never reach the registers): deltaN = trunc(32000 *
//     hz/baseHz / 55555.5 * 65536), hz from the note's starting
//     pitch. Volume reg value = min(255, vol*2+1), written at
//     key-on; key-off writes volume 0 and stops playback.
// ADPCM payloads are produced at load (prepare.js, engine/
// adpcm.js) and decoded by the OPNB core adapter (engine/
// opnb-core.js); the ops below carry file references, like SPW.

import { YM2608Driver } from './ym2608.js?v=v37';
import { pitchEvents, tremoloSteps, ticksPerMsAt } from './ym2151.js?v=v37';

export class YM2203Driver extends YM2608Driver {
  constructor(moduleNo) {
    super(moduleNo, {
      clock: 7987200, fmCount: 3, ssgFirst: 4,
      monoPan: true, rhythmAddr: null, diagPrefix: 'ym2203',
    });
  }
}

// Standalone SSG module (AY8910, v33; user request: 「SSG指定
// されたらYM2608のSSGを使うように」). The genuine chain maps
// SC2_TYPE_AY8910 to MdlDrvSSG itself (MdlDrvBase::CreateInstance)
// — the very class the OPN family delegates its SSG channels to —
// and CreateFreqTbl's AY8910 branch builds the SSG table as
// trunc(chipClock / 16 / freq). The SCCI2 Internal AY8910 device
// clock is 1996800, exactly the OPNA SSG clock (7987200 / 4), so
// the shared tables at clock 7987200 ARE the genuine AY8910
// tables and the channels compile through the same compileSSG
// path as a YM2608's ch 7-9, renumbered to ch 1-3. Playback uses
// an OPNA core whose SSG section renders (worklet mk2608); the
// FM section simply receives no ops. The S command's 0x27 write
// is dropped (ssgOnly): MdlDrvSSG has no SE-mode register.
export class SSGDriver extends YM2608Driver {
  constructor(moduleNo) {
    super(moduleNo, {
      clock: 7987200, fmCount: 0, ssgFirst: 1,
      rhythmAddr: null, diagPrefix: 'ssg', ssgOnly: true,
    });
  }
}

const v127Of = (ev) => ev.vStep !== null && ev.vStep !== undefined
  ? Math.trunc(ev.vStep * 127 / 15) : (ev.vol127 ?? 127);
const panBitsOf = (ev) => {
  if (ev.panLR) {
    const [l, r] = ev.panLR;
    return (l > 0 ? 0x80 : 0) | (r > 0 ? 0x40 : 0);
  }
  if (ev.pan === 1) return 0x80;
  if (ev.pan === 2) return 0x40;
  return 0xC0;
};

export class YM2610Driver extends YM2608Driver {
  constructor(moduleNo) {
    super(moduleNo, {
      clock: 8000000, fmCount: 6, ssgFirst: 7,
      rhythmAddr: 0x101, diagPrefix: 'ym2610',
    });
  }
  compileChannel(chan, song, diagnostics) {
    const ch = chan.ch;
    if (ch >= 10 && ch <= 15) return this.compileAdpcmA(chan, song);
    if (ch === 16) return this.compileAdpcmB(chan, song);
    return super.compileChannel(chan, song, diagnostics);
  }
  compileAdpcmA(chan, song) {
    const ops = [];
    const a = chan.ch - 10; // ADPCM-A channel 0..5
    const pcmTable = song.pcm[this.module] || {};
    let masked = !!chan.maskedInit;
    const ends = this.noteEnds(chan);
    // RP rhythm-part mask (R03, v34): module-wide state in the
    // genuine sequencer — an RP executed by ANY channel of the
    // module gates the ADPCM-A key-ons of all of them
    // (MdlDrvYM2610::onKey: while m_bPart != 0, a channel whose
    // bit 1<<(ch-10) is clear returns without keying on; mask 0
    // enables every channel). RP events from other channels
    // apply in genuine drive order (tick, then channel
    // ascending); this channel's own RP events apply in stream
    // order as the loop reaches them.
    const others = [];
    for (const c of song.channels || []) {
      if (c.module !== this.module || c.ch === chan.ch) continue;
      for (const e of c.events) if (e.type === 'rhythmPart') others.push({ tick: e.tick, ch: c.ch, value: e.value });
    }
    others.sort((x, y) => (x.tick - y.tick) || (x.ch - y.ch));
    let oi = 0, rpMask = 0;
    const applyOthers = (tick) => {
      while (oi < others.length
        && (others[oi].tick < tick || (others[oi].tick === tick && others[oi].ch < chan.ch))) {
        rpMask = others[oi].value; oi++;
      }
    };
    for (const ev of chan.events) {
      applyOthers(ev.tick);
      if (ev.type === 'rhythmPart') { rpMask = ev.value; continue; }
      if (ev.type === 'mask') { masked = !!ev.value; continue; }
      if (ev.type === 'rhythmVol') {
        const rop = this.rhythmOp(ev.tick, ev.value);
        if (rop) ops.push(rop);
        continue;
      }
      if (ev.type !== 'note') continue;
      if (masked) continue;
      if (rpMask !== 0 && !(rpMask & (1 << a))) continue; // RP gate: the genuine onKey returns without keying on
      const num = ev.tone;
      if (num === null || num === undefined) continue;
      const pcm = pcmTable[num];
      if (!pcm || pcm.bank !== 1) { ops.push({ tick: ev.tick, type: 'missingSample', ch: chan.ch, num }); continue; }
      const v127 = v127Of(ev);
      const bits = panBitsOf(ev);
      ops.push({
        tick: ev.tick, type: 'adpcmA', ch: a, num, file: pcm.file,
        vol: Math.trunc(v127 * 31 / 127), pan: bits,
      });
      const trem = tremoloSteps(ev, Math.max(0, (ends.get(ev) ?? ev.tick) - ev.tick), ticksPerMsAt(song, ev.tick));
      if (trem) for (const s of trem) {
        const v = Math.max(0, Math.min(127, v127 + s.offset));
        ops.push({ tick: ev.tick + s.dt, type: 'adpcmAVol', ch: a, vol: Math.trunc(v * 31 / 127), pan: bits });
      }
      ops.push({ tick: ev.tick + Math.round(ev.gate), type: 'adpcmADump', ch: a });
    }
    return ops;
  }
  compileAdpcmB(chan, song) {
    const ops = [];
    const pcmTable = song.pcm[this.module] || {};
    let masked = !!chan.maskedInit;
    const ends = this.noteEnds(chan);
    for (const ev of chan.events) {
      if (ev.type === 'mask') { masked = !!ev.value; continue; }
      if (ev.type === 'rhythmVol') {
        const rop = this.rhythmOp(ev.tick, ev.value);
        if (rop) ops.push(rop);
        continue;
      }
      if (ev.type !== 'note') continue;
      if (masked) continue;
      const num = ev.tone;
      if (num === null || num === undefined) continue;
      const pcm = pcmTable[num];
      if (!pcm || (pcm.bank ?? 0) !== 0) { ops.push({ tick: ev.tick, type: 'missingSample', ch: chan.ch, num }); continue; }
      const v127 = v127Of(ev);
      const detuneFactor = Math.pow(2, (ev.detune || 0) / 64 / 12);
      const deltaNFor = (midiFloat) => {
        const dFreq = 32000 * Math.pow(2, (midiFloat - pcm.baseMidi) / 12) * detuneFactor;
        return Math.trunc(dFreq / 55555.5 * 65536) & 0xFFFF;
      };
      // deltaN is fixed at key-on from the note's starting pitch
      // (genuine setToneNo stores the tone; only onKey writes the
      // deltaN registers — no mid-note pitch ops for this channel).
      const noteLen = Math.max(0, (ends.get(ev) ?? ev.tick) - ev.tick);
      const gliding = ev.glideFrom !== null && ev.glideFrom !== undefined;
      const pe = gliding ? null : pitchEvents(ev, noteLen, ticksPerMsAt(song, ev.tick));
      const startMidi = gliding ? ev.glideFrom : (pe ? pe.start64 / 64 : ev.midi);
      ops.push({
        tick: ev.tick, type: 'adpcmB', ch: 0, num, file: pcm.file,
        deltaN: deltaNFor(startMidi),
        vol: Math.min(255, v127 * 2 + 1), pan: panBitsOf(ev),
      });
      const trem = tremoloSteps(ev, noteLen, ticksPerMsAt(song, ev.tick));
      if (trem) for (const s of trem) {
        const v = Math.max(0, Math.min(127, v127 + s.offset));
        ops.push({ tick: ev.tick + s.dt, type: 'adpcmBVol', ch: 0, vol: Math.min(255, v * 2 + 1) });
      }
      ops.push({ tick: ev.tick + Math.round(ev.gate), type: 'adpcmBOff', ch: 0 });
    }
    return ops;
  }
}
