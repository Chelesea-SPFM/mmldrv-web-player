// SPW / SPPCM driver: note events -> sample trigger ops.
// @<n> on an SPW channel selects the PCM number loaded by the P command.
// Pitch: playback rate = 2^((noteMidi - baseMidi)/12), baseMidi from P.
// Pan: p<n> (FM-style 1/2/3) or p<L>,<R> (0..127 each, SPPCM style).
// E envelope (non-zero) is passed through and applied to the sample voice
// gain in the worklet (SPPCM software envelope equivalent).
// Samples whose data could not be decoded (.mpd, pending research) are
// flagged at build time by the app, not here.

import { glideSteps, pitchEvents, tremoloSteps } from './ym2151.js?v=v29';

export class SPWDriver {
  constructor(moduleNo) { this.module = moduleNo; }
  compileChannel(chan, song) {
    const ops = [];
    const pcmTable = song.pcm[this.module] || {};
    let masked = !!chan.maskedInit;
    const ends = new Map();
    {
      const notes = chan.events.filter(e => e.type === 'note');
      notes.forEach((n, k) => ends.set(n, k + 1 < notes.length ? notes[k + 1].tick : (chan.totalTicks ?? n.tick + n.dur)));
    }
    for (const ev of chan.events) {
      if (ev.type === 'mask') { masked = !!ev.value; continue; }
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
      const pcm = pcmTable[num];
      if (!pcm) { ops.push({ tick: ev.tick, type: 'missingSample', ch: chan.ch, num }); continue; }
      // SPPCM volume per the original driver (mdldrvSPPCM.cpp):
      // reg = panVol * iVolume * MasterVolume / (127*127), iVolume
      // being the NON-FM conversion trunc(v*127/15) for v notes (raw
      // value for V notes). Normalised here to a 0..1 gain factor.
      const v127 = ev.vStep !== null && ev.vStep !== undefined ? Math.trunc(ev.vStep * 127 / 15) : (ev.vol127 ?? 127);
      const gainsFor = (v) => {
        const g = v / 127;
        let gL = g, gR = g;
        if (ev.panLR) { gL = g * ev.panLR[0] / 127; gR = g * ev.panLR[1] / 127; }
        else if (ev.pan === 1) gR = 0;
        else if (ev.pan === 2) gL = 0;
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
      const pe = gliding ? null : pitchEvents(ev, noteLen);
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
      const trem = tremoloSteps(ev, noteLen);
      if (trem) for (const s of trem) {
        const [gL, gR] = gainsFor(Math.max(0, Math.min(127, v127 + s.offset)));
        ops.push({ tick: ev.tick + s.dt, type: 'spwGain', ch: chan.ch, gainL: gL, gainR: gR });
      }
    }
    return ops;
  }
}
