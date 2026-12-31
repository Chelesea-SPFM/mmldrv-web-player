// SPW / SPPCM driver: note events -> sample trigger ops.
// @<n> on an SPW channel selects the PCM number loaded by the P command.
// Pitch: playback rate = 2^((noteMidi - baseMidi)/12), baseMidi from P.
// Pan: p<n> (FM-style 1/2/3) or p<L>,<R> (0..127 each, SPPCM style).
// E envelope (non-zero) is passed through and applied to the sample voice
// gain in the worklet (SPPCM software envelope equivalent).
// Samples whose data could not be decoded (.mpd, pending research) are
// flagged at build time by the app, not here.

import { glideSteps, pitchEvents, tremoloSteps, ticksPerMsAt } from './ym2151.js?v=v36';

export class SPWDriver {
  constructor(moduleNo) { this.module = moduleNo; }
  compileChannel(chan, song) {
    // SPPCM-typed modules render through the faithful virtual
    // device port (src/engine/sppcm-device.js) from v30 — see
    // compileDeviceChannel below and docs/SPPCM_DEVICE.md. SPW
    // modules keep the voice model in the rest of this method,
    // byte-for-byte as verified through v29.
    if ((song.modules[this.module] || '').toUpperCase() === 'SPPCM')
      return this.compileDeviceChannel(chan, song);
    const ops = [];
    const pcmTable = song.pcm[this.module] || {};
    let masked = !!chan.maskedInit;
    let curMode = 0; // M command state (v34 R14)
    let curHz = null; // H command state (v34 R02): tracked on the
    // voice path -- the genuine H affects only the SPPCM DEVICE's
    // resampling granularity (setPcmRate / setSynthesizeBit write
    // +0x09/+0x06 and setToneNo never reads them), and the voice
    // model has no counterpart; the device path applies it fully.
    const ends = new Map();
    {
      const notes = chan.events.filter(e => e.type === 'note');
      notes.forEach((n, k) => ends.set(n, k + 1 < notes.length ? notes[k + 1].tick : (chan.totalTicks ?? n.tick + n.dur)));
    }
    for (const ev of chan.events) {
      if (ev.type === 'mask') { masked = !!ev.value; continue; }
      if (ev.type === 'pcmHz') { curHz = ev; continue; }
      if (ev.type === 'mode') { curMode = ev.value; continue; }
      if (ev.type === 'ef') { // EF state change: forwarded as an op; the renderer keeps per-channel FX state
        ops.push({
          tick: ev.tick, type: 'ef', ch: chan.ch,
          reverb: ev.reverb, pattern: ev.pattern, echo: ev.echo, echoTime: ev.echoTime,
        });
        continue;
      }
      if (ev.type !== 'note') continue;
      if (masked) continue; // MASK: key on/off suppressed (see ym2151.js)
      const noteLen = Math.max(0, (ends.get(ev) ?? ev.tick) - ev.tick);
      const num = ev.tone;
      if (num === null || num === undefined) continue;
      // Genuine changeTone order: a P sample wins; otherwise an
      // @w wavetable definition under the same number sounds
      // (v32); otherwise (v34 R14/R28) the tone's own first 32
      // parameter bytes become the waveform (prepare.js '@t').
      // In noise modes M3-5 the generated noise table stays
      // loaded whatever the tone number names (v34 R14) and the
      // note plays it at the wavetable rate trunc(32 * hz).
      // (M1's device quantization, +0x0B=1, has no voice-model
      // counterpart and is not reproduced here.)
      const pcm = (curMode >= 3 && curMode <= 5) ? { file: '@noise' + curMode, baseMidi: 60 }
        : pcmTable[num] || ((song.waves || {})[num] ? { file: '@w' + num, baseMidi: 60 } : null)
        || ((song.tones || {})[num] ? { file: '@t' + num, baseMidi: 60 } : null);
      if (!pcm) { ops.push({ tick: ev.tick, type: 'missingSample', ch: chan.ch, num }); continue; }
      // SPPCM volume per the original driver (mdldrvSPPCM.cpp):
      // reg = panVol * iVolume * MasterVolume / (127*127), iVolume
      // being the NON-FM conversion trunc(v*127/15) for v notes (raw
      // value for V notes). Normalised here to a 0..1 gain factor.
      const v127 = ev.vStep !== null && ev.vStep !== undefined ? Math.trunc(ev.vStep * 127 / 15) : (ev.vol127 ?? 127);
      const gainsFor = (v, src = ev) => {
        const g = v / 127;
        let gL = g, gR = g;
        if (src.panLR) { gL = g * src.panLR[0] / 127; gR = g * src.panLR[1] / 127; }
        else if (src.pan === 1) gR = 0;
        else if (src.pan === 2) gL = 0;
        return [gL, gR];
      };
      const [gainL, gainR] = gainsFor(v127);
      const detuneFactor = Math.pow(2, ev.detune / 64 / 12);
      const rateFor = (midiFloat) => Math.pow(2, (midiFloat - pcm.baseMidi) / 12) * detuneFactor;
      // Glide ({} groups): the genuine sequencer's portamento drives
      // the SPPCM rate per tick exactly like the FM chips' pitch (the
      // captured genuine SPW stream shows the 96-step rate ramp for
      // VALKEN M3 ch14/15; see glideSteps in drivers/ym2151.js). The
      // voice starts at the START pitch's rate; each changed step is
      // a 'spwRate' op the renderers apply to the live voice.
      const gliding = ev.glideFrom !== null && ev.glideFrom !== undefined;
      // Tone move / arpeggio / auto-portamento (v26): the rate
      // follows the per-tick pitch path; the sample op starts at
      // the path's start pitch (the previous note's pitch for APL).
      const pe = gliding ? null : pitchEvents(ev, noteLen, ticksPerMsAt(song, ev.tick));
      const sampleOp = {
        tick: ev.tick, type: 'sample', ch: chan.ch, num,
        file: pcm.file,
        rate: rateFor(gliding ? ev.glideFrom : (pe ? pe.start64 / 64 : ev.midi)),
        gainL, gainR,
        gateTicks: Math.round(ev.gate),
        env: ev.env && ev.env.some(v => v !== 0) ? ev.env : null,
      };
      if (sampleOp.env && ev.envInt !== undefined) sampleOp.envInt = ev.envInt; // ESP (v26)
      ops.push(sampleOp);
      if (gliding) {
        const gs = glideSteps(ev);
        for (const s of gs.steps)
          ops.push({ tick: ev.tick + gs.delay + s.dt, type: 'spwRate', ch: chan.ch, rate: rateFor(s.tone64 / 64) });
      }
      if (pe) for (const s of pe.steps)
        ops.push({ tick: ev.tick + s.dt, type: 'spwRate', ch: chan.ch, rate: rateFor(s.tone64 / 64) });
      // Volume LFO (L type != 1): setVolume calls become voice
      // gain updates on the gain path.
      const trem = tremoloSteps(ev, noteLen, ticksPerMsAt(song, ev.tick));
      if (trem) for (const s of trem) {
        const [gL, gR] = gainsFor(Math.max(0, Math.min(127, v127 + s.offset)));
        ops.push({ tick: ev.tick + s.dt, type: 'spwGain', ch: chan.ch, gainL: gL, gainR: gR });
      }
      // v36: tie state steps -- setVolume/changePan on the
      // sounding voice (stream commands between tie segments;
      // see compiler.js stateSteps), as spwGain updates carrying
      // the step's own pan state.
      if (ev.stateSteps) for (const s of ev.stateSteps) {
        const sv127 = s.vStep !== null && s.vStep !== undefined ? Math.trunc(s.vStep * 127 / 15) : (s.vol127 ?? 127);
        const [gL, gR] = gainsFor(sv127, s);
        ops.push({ tick: ev.tick + s.dt, type: 'spwGain', ch: chan.ch, gainL: gL, gainR: gR });
      }
    }
    return ops;
  }

  // SPPCM device path (v30): note events -> register-level ops for
  // the SPPCMDevice port, following mdldrvSPPCM.cpp exactly:
  //   changeTone (@ change)  -> sample regs 0x03..0x08 (sppcmTone)
  //   setToneNo (per note)    -> rate reg 0x0A = trunc(sampleRate *
  //                              hz / baseHz) (sppcmRate, ratio form)
  //   setVolume (per note)    -> vol regs 0x01/0x02 =
  //                              trunc(panVol * vol * master / 127^2),
  //                              master = 127 (sppcmVol, integers)
  //   onKey / offKey          -> key reg 0x00 (sppcmKey); with an E
  //                              envelope the key-on is issued by
  //                              the envelope machine instead, and
  //                              offKey writes nothing (adapter-side)
  //   setEffect (EF)          -> regs 0x0C..0x0F (sppcmEf)
  //   H / M commands          -> regs 0x09/0x06 and 0x0B (sppcmReg),
  //                              modes 3-5 also swap in the generated
  //                              noise table (sppcmNoise)
  // The @w wavetable path (v32): a tone number with no P sample
  // but an @w definition uploads the 32-byte table as a synthetic
  // sample (prepare.js) via the same sppcmTone op, and setToneNo
  // takes the wavetable branch — dSample = trunc(32 * hz) in
  // every mode 0-5 — so its rate ops carry the absolute rate
  // whenever the current tone is a wavetable. In noise modes
  // (M3-5) changeTone does NOT upload the table (the generated
  // noise table stays loaded), exactly as in the genuine driver.
  compileDeviceChannel(chan, song) {
    const ops = [];
    const pcmTable = song.pcm[this.module] || {};
    let masked = !!chan.maskedInit;
    const ends = new Map();
    {
      const notes = chan.events.filter(e => e.type === 'note');
      notes.forEach((n, k) => ends.set(n, k + 1 < notes.length ? notes[k + 1].tick : (chan.totalTicks ?? n.tick + n.dur)));
    }
    let curNum = undefined; // last tone number sent to the device
    let curWave = false; // current tone is an @w wavetable (v32)
    let lastEnvKey = undefined;
    let curMode = 0; // M command state (wavetable branches in setToneNo)
    const panVolsFor = (ev) => {
      if (ev.panLR) return [ev.panLR[0], ev.panLR[1]];
      if (ev.pan === 1) return [127, 0];
      if (ev.pan === 2) return [0, 127];
      return [127, 127];
    };
    const volOp = (tick, ev, v127) => {
      const [pl, pr] = panVolsFor(ev);
      ops.push({
        tick, type: 'sppcmVol', ch: chan.ch,
        volL: Math.trunc(pl * v127 / 127), volR: Math.trunc(pr * v127 / 127),
        chanVol: v127, panL: pl, panR: pr,
      });
    };
    for (const ev of chan.events) {
      if (ev.type === 'mask') { masked = !!ev.value; continue; }
      if (ev.type === 'ef') {
        ops.push({
          tick: ev.tick, type: 'sppcmEf', ch: chan.ch,
          fact: ev.reverb, kind: ev.pattern, fbFact: ev.echo, fbTime: ev.echoTime,
        });
        continue;
      }
      if (ev.type === 'pcmHz') {
        ops.push({ tick: ev.tick, type: 'sppcmReg', ch: chan.ch, reg: 0x09, data: ev.hz | 0 });
        if (ev.bit !== null && ev.bit !== undefined)
          ops.push({ tick: ev.tick, type: 'sppcmReg', ch: chan.ch, reg: 0x06, data: (0xFFFFFFFF << (16 - ev.bit)) | 0 });
        continue;
      }
      if (ev.type === 'mode') {
        curMode = ev.value;
        ops.push({ tick: ev.tick, type: 'sppcmReg', ch: chan.ch, reg: 0x0b, data: ev.value === 1 ? 1 : 0 });
        if (ev.value >= 3 && ev.value <= 5)
          ops.push({ tick: ev.tick, type: 'sppcmNoise', ch: chan.ch, mode: ev.value });
        continue;
      }
      if (ev.type !== 'note') continue;
      if (masked) continue;
      const noteLen = Math.max(0, (ends.get(ev) ?? ev.tick) - ev.tick);
      const num = ev.tone;
      if (num === null || num === undefined) continue;
      const pcm = pcmTable[num];
      const wave = !pcm && !!(song.waves || {})[num];
      // v34 R14/R28: no P sample and no @w -- the tone's first 32
      // parameter bytes are the waveform (prepare.js '@t'),
      // uploaded exactly like an @w table.
      const toneWave = !pcm && !wave && !!(song.tones || {})[num];
      if (!pcm && !wave && !toneWave) { ops.push({ tick: ev.tick, type: 'missingSample', ch: chan.ch, num }); continue; }
      const v127 = ev.vStep !== null && ev.vStep !== undefined ? Math.trunc(ev.vStep * 127 / 15) : (ev.vol127 ?? 127);
      const detuneFactor = Math.pow(2, ev.detune / 64 / 12);
      const rateFor = (midiFloat) => Math.pow(2, (midiFloat - (pcm ? pcm.baseMidi : 60)) / 12) * detuneFactor;
      // Noise modes (M3-5) and wavetable tones: setToneNo's
      // wavetable branches all reduce to dSample = trunc(32 * hz)
      // — the rate op carries the absolute device rate instead of
      // a sample ratio.
      const hzFor = (midiFloat) => 32.70 * Math.pow(2, (midiFloat - 24) / 12) * detuneFactor;
      const rateOp = (tick, midiFloat) => (curMode >= 3 && curMode <= 5) || curWave
        ? { tick, type: 'sppcmRate', ch: chan.ch, abs: Math.trunc(32 * hzFor(midiFloat)) }
        : { tick, type: 'sppcmRate', ch: chan.ch, ratio: rateFor(midiFloat) };
      const gliding = ev.glideFrom !== null && ev.glideFrom !== undefined;
      const pe = gliding ? null : pitchEvents(ev, noteLen, ticksPerMsAt(song, ev.tick));
      // E envelope state change (setEnvelope): emitted on change,
      // before the note's key-on, like the genuine command stream.
      const envNow = ev.env && ev.env.some(v => v !== 0) ? ev.env : null;
      const envKey = envNow ? envNow.join(',') + '|' + (ev.envInt ?? '') : '';
      if (envKey !== lastEnvKey) {
        lastEnvKey = envKey;
        const op = { tick: ev.tick, type: 'sppcmEnv', ch: chan.ch, env: envNow };
        if (envNow && ev.envInt !== undefined) op.envInt = ev.envInt;
        ops.push(op);
      }
      if (num !== curNum) {
        curNum = num;
        if (pcm) {
          curWave = false;
          ops.push({ tick: ev.tick, type: 'sppcmTone', ch: chan.ch, num, file: pcm.file });
        } else if (curMode >= 3 && curMode <= 5) {
          // Noise mode: changeTone leaves the generated noise
          // table loaded (no wavetable upload).
          curWave = false;
        } else {
          curWave = true;
          ops.push({ tick: ev.tick, type: 'sppcmTone', ch: chan.ch, num, file: wave ? '@w' + num : '@t' + num });
        }
      }
      ops.push(rateOp(ev.tick, gliding ? ev.glideFrom : (pe ? pe.start64 / 64 : ev.midi)));
      volOp(ev.tick, ev, v127);
      ops.push({ tick: ev.tick, type: 'sppcmKey', ch: chan.ch, on: true });
      if (gliding) {
        const gs = glideSteps(ev);
        for (const s of gs.steps)
          ops.push(rateOp(ev.tick + gs.delay + s.dt, s.tone64 / 64));
      }
      if (pe) for (const s of pe.steps)
        ops.push(rateOp(ev.tick + s.dt, s.tone64 / 64));
      const trem = tremoloSteps(ev, noteLen, ticksPerMsAt(song, ev.tick));
      if (trem) for (const s of trem)
        volOp(ev.tick + s.dt, ev, Math.max(0, Math.min(127, v127 + s.offset)));
      // v36: tie state steps -- setVolume/changePan on the
      // sounding voice (stream commands between tie segments):
      // a vol op at each boundary carrying the step's volume and
      // pan state (volOp reads pan/panLR off the passed state).
      if (ev.stateSteps) for (const s of ev.stateSteps) {
        const sv127 = s.vStep !== null && s.vStep !== undefined ? Math.trunc(s.vStep * 127 / 15) : (s.vol127 ?? 127);
        volOp(ev.tick + s.dt, s, sv127);
      }
      ops.push({ tick: ev.tick + Math.round(ev.gate), type: 'sppcmKey', ch: chan.ch, on: false });
    }
    return ops;
  }
}
