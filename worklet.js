// AudioWorklet engine for WEB版MMLDRV (Phase 1-2).
// Receives ONE OP STREAM PER CHANNEL (all modules: YM2151 + YM2608
// + SPW) plus decoded sample data, and renders everything from one
// sample clock. Each channel stream has its own playback position
// and wraps at its own end-of-data back to its own ¥ loop point —
// the genuine driver's per-channel looping (chipdrv/mmldrv.cpp:
// MMLDRV_CMD_LOOP / MMLDRV_CMD_EOD) — so channels with unrelated
// periods loop independently and indefinitely, exactly as authored.
// Ops are dispatched in segments between op timestamps
// (sample-accurate to the op, rendering in sub-blocks).

import { YM2151Core, YM2608Core } from './fm-core.js?v=v26';
import { loadYmfm, YM2151YmfmCore, YM2608YmfmCore } from './ymfm-core.js?v=v26';
import { loadFmgen, YM2151FmgenCore, YM2608FmgenCore } from './fmgen-core.js?v=v26';
import { mixGainsFor, ssgTrimFor } from './mix-gains.js?v=v26';
import { SPWFx } from './spw-fx.js?v=v26';
import { createPcmEnv, triggerPcmEnv, stepPcmEnv } from './spw-env.js?v=v26';
import { QUARTER } from './compiler.js?v=v26';

// SPW rule-D tail fade (seconds), per sample class: after key-off the
// voice plays out the current sample pass, but under a raised-cosine
// fade so sustained samples (e.g. strings) do not linger at full level
// until the pass ends (WORKLOG "SPWテールフェード" /
// "SPWテール再校正"). Class by sample file name: str* = strings,
// dg_*/mg_* = guitar, everything else = drums/percussion.
// Same values/model as the offline render tools
// (tools/render-test*.mjs, MMLDRV_TAIL_* there).
const SPW_TAIL_FADE_SEC = { str: 0.25, gtr: 0.05, drm: 0.3 };
// SPW per-class gain (WORKLOG "SPWパート内バランス検証"): the v->gain
// path itself is linear v/15 x pan/127, matching the original driver's
// semantics (the FM side's v was measured to be a linear amplitude
// ratio too), so no curve change. Strings measured ~+2 dB short
// against the reference in sustain sections (residual attribution and
// gain sweep agree), hence str x1.26 (+2.0 dB). Guitar gain sweep
// showed the current level is already optimal in its band (its
// problem was the 0.4 s tail smearing attacks, fixed above); drums
// are the user's accepted anchor and stay at unity.
const SPW_CLASS_GAIN = { str: 1.26, gtr: 1.0, drm: 1.0 };
function sampleClass(file) {
  const f = (file || '').toLowerCase();
  if (f.startsWith('str')) return 'str';
  if (f.startsWith('dg_') || f.startsWith('mg_')) return 'gtr';
  return 'drm';
}
function tailFadeGain(tailFrames, sr, fadeSec) {
  if (fadeSec <= 0) return 1;
  const x = tailFrames / (fadeSec * sr);
  if (x >= 1) return 0;
  return 0.5 * (1 + Math.cos(Math.PI * x));
}
// SPW in-gate loop model -- SOURCE TRUTH (chipdrv/mdldrvSPPCM.cpp
// setPcmData; same as tools/render-test2.mjs): the loop region is
// the sample's WAV smpl chunk. With an smpl loop the device plays
// [0, loopEnd) and wraps to loopStart; data past loopEnd never
// sounds. Without one the sample is a pure one-shot (this matches
// the reference recording: no discrete repeats, cymbal decays are
// single and smooth). Only sbhho_32k_loop [1810,4579], str01_32k
// [1424,16735] and choir_ah_c4 [59,22009] carry smpl loops. The
// previous name/sustain heuristics (with crossfade loop + envelope
// flattening) are retired; key-off behaviour stays rule D (play
// out the current pass under the tail fade), which is device-
// internal and not specified by the driver source.
// Sample fetching uses Catmull-Rom cubic interpolation: linear
// dulled attacks when resampling the 32 kHz samples (first-5 ms
// peak -0.3..-0.9 dB, >8 kHz share -19..-54% vs an FFT-resampled
// reference); cubic recovers most of both.
function fetchSample(arr, p) {
  const n = arr.length, i = Math.floor(p), t = p - i;
  const p0 = arr[Math.max(0, i - 1)], p1 = arr[i], p2 = arr[Math.min(n - 1, i + 1)], p3 = arr[Math.min(n - 1, i + 2)];
  return 0.5 * ((2 * p1) + (-p0 + p2) * t + (2 * p0 - 5 * p1 + 4 * p2 - p3) * t * t + (-p0 + 3 * p1 - 3 * p2 + p3) * t * t * t);
}
function spwLoopInfo(file, s) {
  if (s.loop && s.loop.end > s.loop.start && s.loop.end <= s.ch0.length)
    return { mode: 'smpl', loopStart: s.loop.start, loopEnd: s.loop.end };
  return { mode: 'oneshot' };
}

class MMLDrvEngine extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ready = false;
    this.playing = false;
    // Per-channel playback states (see initAsync): each is
    // { ops, idx, offset, endFrame, hasLoop, loopStartFrame,
    //   loopIdx, periodFrames, done }.
    // `offset` is the global frame that currently maps to the
    // channel's local frame 0; it advances by periodFrames at every
    // wrap, so an op's global firing frame is op.at + offset.
    this.channels = [];
    this.progressCh = null; // channel state with the largest endFrame
    // (drives the progress position and the 'looped' notification)
    this.totalOps = 0;
    this.frame = 0; this.totalFrames = 0;
    this.cores = new Map(); // module -> {kind, core}
    this.spwFx = new Map(); // module -> SPWFx (EF reverb/echo for SPW modules)
    this.mixGains = null; // module -> amplitude gain (docs/BALANCE.md), null = unity
    this.userGains = new Map(); // module -> user amplitude multiplier (UI module
    // volume sliders), applied ON TOP of the staging gain (mixGains / unity).
    // Set via init (d.moduleGains) and live 'moduleGain' / 'moduleGains'
    // messages; absent = 1 (no change). See tools/verify-module-gains.mjs.
    this.samples = new Map(); // file(lowercase) -> {ch0, ch1, rate}
    this.voices = [];
    this.missing = new Set();
    this.port.onmessage = (e) => this.onMsg(e.data);
  }
  ticksToFrames(tick) {
    // tempo map: array of [tick, tempo]; integrate
    let frames = 0, prev = 0, tempo = this.tempoMap[0][1];
    for (const [t, tp] of this.tempoMap) {
      if (t >= tick) break;
      frames += (t - prev) * (60 / (tempo * QUARTER)) * sampleRate;
      prev = t; tempo = tp;
    }
    frames += (tick - prev) * (60 / (tempo * QUARTER)) * sampleRate;
    return Math.round(frames);
  }
  // Effective per-module gain: staging (mix-gains.js, or unity under
  // neutralMix) x user slider multiplier.
  effGain(mod) {
    const base = this.mixGains ? (this.mixGains.get(mod) ?? 1) : 1;
    const user = this.userGains.get(mod);
    return user === undefined ? base : base * user;
  }
  onMsg(d) {
    if (d.type === 'init') { this.initAsync(d); return; }
    if (d.type === 'moduleGain') { // live slider move during playback
      if (typeof d.module === 'number' && isFinite(d.gain)) this.userGains.set(d.module, d.gain);
      return;
    }
    if (d.type === 'moduleGains') { // bulk set (e.g. slider reset)
      if (d.gains) for (const [m, g] of Object.entries(d.gains))
        if (isFinite(g)) this.userGains.set(Number(m), g);
      return;
    }
    if (d.type === 'play') {
      if (!this.ready) { this.pendingPlay = true; return; }
      for (const st of this.channels) { st.idx = 0; st.offset = 0; st.done = false; }
      this.frame = 0; this.voices = [];
      for (const fx of this.spwFx.values()) fx.reset();
      this.playing = true;
      return;
    }
    if (d.type === 'stop') {
      this.playing = false; this.pendingPlay = false; this.voices = [];
      for (const fx of this.spwFx.values()) fx.reset();
      for (const { core } of this.cores.values()) if (core) for (const c of core.channels || []) for (const op of c.ops) op.keyOff();
      return;
    }
  }
  async initAsync(d) {
    // FM core selection (d.fmCore): 'fmgen' (default) / 'ymfm' / 'js'.
    // WASM cores fall back fmgen -> ymfm -> JS approximation.
    // The WASM bytes MUST arrive in this init message
    // (d.fmgenWasmBinary / d.wasmBinary, fetched on the main thread
    // by app.js): AudioWorkletGlobalScope forbids import() and has
    // no fetch/XMLHttpRequest, so the cores cannot load anything by
    // themselves here (2026-12-22 live-browser bug; see
    // fmgen-core.js / ymfm-core.js glueArgs).
    let kind = 'js', ymfmMod = null, fmgenMod = null;
    if (d.fmCore !== 'js') {
      if (d.fmCore !== 'ymfm') {
        try { fmgenMod = await loadFmgen(d.fmgenWasmBinary || undefined); if (fmgenMod) kind = 'fmgen'; }
        catch (e) { this.port.postMessage({ type: 'note', msg: 'fmgen 読込失敗: ' + (e && e.message || e) }); }
      }
      if (!fmgenMod) {
        try { ymfmMod = await loadYmfm(d.wasmBinary || undefined); if (ymfmMod) kind = 'ymfm'; }
        catch (e) { this.port.postMessage({ type: 'note', msg: 'ymfm 読込失敗、JSコアで代替します: ' + (e && e.message || e) }); }
      }
    }
    // YM2151 cores run at the module's genuine chip clock (assigned
    // in song-builder: first YM2151 module 4 MHz, others
    // 3.579545 MHz), matching the driver's setToneNo compensation.
    const mk2151 = (clock = 3579545) => kind === 'fmgen' ? new YM2151FmgenCore(fmgenMod, clock) : kind === 'ymfm' ? new YM2151YmfmCore(ymfmMod, clock) : new YM2151Core();
    const mk2608 = () => kind === 'fmgen' ? new YM2608FmgenCore(fmgenMod, 1996800) : kind === 'ymfm' ? new YM2608YmfmCore(ymfmMod, 1996800) : new YM2608Core(1996800);
    this.tempoMap = d.tempoMap;
    this.cores.clear();
    this.spwFx.clear();
    // d.neutralMix: user-supplied MML (paste / file) plays at unity
    // staging — the per-song mix gains / SSG trims in mix-gains.js are
    // fitted for the two built-in preset songs only and must not leak
    // onto other songs that happen to share a module signature.
    const ssgTrims = d.neutralMix ? null : ssgTrimFor(d.modules); // HYDDRA only: SSG -2 dB inside M2/M5 (mix-gains.js)
    for (const mod of d.modules) {
      if (mod.chip === 'YM2151') { const c = mk2151(mod.clock ?? 3579545); c.sampleRate = sampleRate; this.cores.set(mod.module, { kind: 'fm', core: c }); }
      else if (mod.chip === 'YM2608') { const c = mk2608(); c.sampleRate = sampleRate; if (c.ssg) c.ssg.sampleRate = sampleRate; if (kind === 'fmgen' && ssgTrims && ssgTrims.has(mod.module)) c.ssgTrim = ssgTrims.get(mod.module); this.cores.set(mod.module, { kind: 'fm', core: c }); }
      else if (mod.chip === 'SPW' || mod.chip === 'SPPCM') { this.cores.set(mod.module, { kind: 'spw' }); this.spwFx.set(mod.module, new SPWFx(sampleRate)); }
    }
    this.port.postMessage({ type: 'note', msg: kind === 'fmgen' ? 'FMコア: fmgen (WASM)' : kind === 'ymfm' ? 'FMコア: ymfm (WASM)' : 'FMコア: JS近似' });
    this.mixGains = d.neutralMix ? null : mixGainsFor(d.modules);
    // User module-volume sliders (linear multipliers, keyed by
    // module number). Reset on every init so a new song never
    // inherits stale values beyond what the UI sends.
    this.userGains.clear();
    if (d.moduleGains) for (const [m, g] of Object.entries(d.moduleGains))
      if (isFinite(g)) this.userGains.set(Number(m), g);
    if (this.mixGains) {
      this.port.postMessage({ type: 'note', msg: 'ミックスバランス調整を適用しました (docs/BALANCE.md)' });
    }
    if (ssgTrims) {
      this.port.postMessage({ type: 'note', msg: 'SSGトリムを適用しました (HYDDRA M2/M5 SSG -2 dB)' });
    }
    { // (original init body continues below)
      this.samples.clear();
      for (const [file, s] of Object.entries(d.samples)) this.samples.set(file.toLowerCase(), s);
      // Convert each channel's ops to frame positions; convert
      // tick-based durations to seconds. Ops keep their authored
      // `tick` (the loop bookkeeping and tempo lookups use it).
      const convert = (list) => list.map(o => {
        const out = { ...o, at: this.ticksToFrames(o.tick) };
        const spb = 60 / (this.tempoAt(o.tick) * QUARTER); // seconds per tick at this point
        if (o.delayTicks) out.delaySec = o.delayTicks * spb;
        if (o.riseSteps !== undefined) out.riseSec = (o.riseSteps && o.rateHz) ? o.riseSteps / (32 * o.rateHz) : 0;
        if (o.gateTicks && o.type === 'ssgEnv') out.gateSec = o.gateTicks * spb;
        return out;
      }).sort((a, b) => a.at - b.at);
      // Per-channel playback states. d.channels comes from
      // prepare.js workletChannels(): { module, ch, ops,
      // loopStartTick, endTick } per channel. d.setupOps are the
      // module-level one-shot ops (buildSongOps setupOps, e.g. the
      // YM2608 0x29 mode writes): they ride along as one extra
      // stream with no loop point and end at their last op.
      const mkState = (ops, loopStartTick, endTick) => {
        const st = {
          ops, idx: 0, offset: 0, done: false,
          endFrame: this.ticksToFrames(endTick || 0),
          hasLoop: false, loopStartFrame: -1, loopIdx: 0, periodFrames: 0,
        };
        if (typeof loopStartTick === 'number' && loopStartTick >= 0 && loopStartTick < (endTick || 0)) {
          st.loopStartFrame = this.ticksToFrames(loopStartTick);
          st.periodFrames = st.endFrame - st.loopStartFrame;
          if (st.periodFrames > 0) {
            st.hasLoop = true;
            // First op of the loop segment: the first op whose
            // authored tick reaches the loop point. (The converted
            // list stays tick-ordered: ticksToFrames is monotonic
            // and Array.sort is stable.)
            const li = ops.findIndex(o => o.tick >= loopStartTick);
            st.loopIdx = li < 0 ? ops.length : li;
          }
        }
        return st;
      };
      this.channels = [];
      for (const c of d.channels || [])
        this.channels.push(mkState(convert(c.ops || []), c.loopStartTick, c.endTick));
      if (Array.isArray(d.setupOps) && d.setupOps.length) {
        const sops = convert(d.setupOps);
        this.channels.push(mkState(sops, null, sops.length ? sops[sops.length - 1].tick : 0));
      }
      this.totalOps = this.channels.reduce((n, st) => n + st.ops.length, 0);
      this.totalFrames = this.ticksToFrames(d.totalTicks);
      // The progress position follows the longest channel: its
      // local frame position is the song position (it wraps at that
      // channel's own loop point after the first pass).
      this.progressCh = null;
      for (const st of this.channels)
        if (!this.progressCh || st.endFrame > this.progressCh.endFrame) this.progressCh = st;
      this.missing = new Set(d.missingSamples || []);
      this.ready = true;
      this.port.postMessage({ type: 'ready', totalSec: this.totalFrames / sampleRate, ops: this.totalOps });
    }
    if (this.pendingPlay) {
      this.pendingPlay = false;
      for (const st of this.channels) { st.idx = 0; st.offset = 0; st.done = false; }
      this.frame = 0; this.voices = []; this.playing = true;
    }
  }
  dispatch(op) {
    const entry = this.cores.get(op.module);
    if (op.type === 'ef') { // SPW EF (reverb/echo) channel state
      const fx = this.spwFx.get(op.module);
      if (fx) fx.setParams(op.ch, op);
      return;
    }
    if (op.type === 'sample') {
      const s = this.samples.get((op.file || '').toLowerCase());
      if (!s) { if (!this.missing.has(op.file)) { this.missing.add(op.file); this.port.postMessage({ type: 'missing', file: op.file }); } return; }
      // SPPCM voice model (verified against the reference recording,
      // see WORKLOG "SPW検証"): a channel is monophonic — a retrigger
      // cuts the previous voice on the same channel. While the key is
      // on (gate), playback follows spwLoopInfo (WAV smpl chunk,
      // source-faithful): smpl samples wrap [loopStart, loopEnd),
      // everything else is one-shot. At key-off the voice is NOT
      // cut — it plays out to the end of the current pass, under
      // the tail fade above (WORKLOG "SPWテールフェード").
      this.voices = this.voices.filter(v => !(v.module === op.module && v.ch === op.ch));
      const clsGain = SPW_CLASS_GAIN[sampleClass(op.file)];
      this.voices.push({
        data: s, pos: 0, rate: op.rate * (s.rate / sampleRate), rateScale: s.rate / sampleRate,
        loopInfo: spwLoopInfo(op.file, s),
        module: op.module, ch: op.ch,
        clsGain,
        gainL: op.gainL * clsGain, gainR: op.gainR * clsGain,
        gateLeft: Math.round(op.gateTicks * (60 / (this.tempoAt(op.tick) * QUARTER)) * sampleRate),
        fadeSec: SPW_TAIL_FADE_SEC[sampleClass(op.file)],
        tail: 0, // frames since key-off (tail fade phase)
        envState: this.spwEnvFor(op),
      });
      return;
    }
    if (op.type === 'spwRate') { // SPW glide: per-tick rate update of the live voice (drivers/spw.js)
      const v = this.voices.find(v => v.module === op.module && v.ch === op.ch);
      if (v) v.rate = op.rate * v.rateScale;
      return;
    }
    if (op.type === 'spwGain') { // SPW volume LFO (v26): gain update of the live voice
      const v = this.voices.find(v => v.module === op.module && v.ch === op.ch);
      if (v) { v.gainL = op.gainL * (v.clsGain ?? 1); v.gainR = op.gainR * (v.clsGain ?? 1); }
      return;
    }
    if (!entry || !entry.core) return;
    const core = entry.core;
    if (op.addr !== undefined) core.write(op.addr, op.data);
    else if (op.type === 'vib') core.setVib(op.ch - 1, op.depthSt, op.rateHz, op.delaySec || 0, op.riseSec || 0);
    else if (op.type === 'ssgEnv') core.ssg.setSoftEnv(op.ch, op.env, op.vol127 ?? 127, op.gateSec || 0, op.envInt);
    else if (op.type === 'ssgMixerCh') core.ssg.setChannelMode(op.ch, op.mode);
    else if (op.type === 'ssgVib') core.ssg.setVib(op.ch, op.depthSt, op.rateHz, op.delaySec || 0, op.riseSec || 0);
    // 'missingSample' is ignored here (counted on main thread)
  }
  // SPPCM software envelope (E command): channel-level state, as in
  // the original driver (src/engine/spw-env.js). Triggered on each
  // env-carrying note; the trigger does not reset the level.
  spwEnvFor(op) {
    if (!op.env) return null;
    if (!this.envStates) this.envStates = new Map();
    const key = op.module + ':' + op.ch;
    let e = this.envStates.get(key);
    if (!e) { e = createPcmEnv(op.env, op.envInt); this.envStates.set(key, e); }
    else if (op.envInt !== undefined) e.interval = Math.max(1, op.envInt) / 1000; // ESP (v26)
    triggerPcmEnv(e);
    return e;
  }
  tempoAt(tick) {
    let tempo = this.tempoMap[0][1];
    for (const [t, tp] of this.tempoMap) { if (t > tick) break; tempo = tp; }
    return tempo;
  }
  renderVoices(outL, outR, frames) {
    const dt = 1 / sampleRate;
    for (const fx of this.spwFx.values()) fx.beginBlock(frames);
    // SPPCM envelopes keep running (release) on channels with no
    // live voice, as in the original driver
    if (this.envStates) for (const es of this.envStates.values())
      if (!this.voices.some(v => v.envState === es)) stepPcmEnv(es, false, frames * dt);
    for (let vi = this.voices.length - 1; vi >= 0; vi--) {
      const v = this.voices[vi];
      const mg = this.effGain(v.module);
      const d0 = v.data.ch0, d1 = v.data.ch1 || v.data.ch0;
      const fx = this.spwFx.get(v.module);
      const fxDry = fx && fx.active(v.ch) ? fx.dry(v.ch) : null;
      let done = false;
      for (let f = 0; f < frames; f++) {
        const gateOn = v.gateLeft > 0;
        if (gateOn) v.gateLeft--;
        let tf = 1; // tail fade (key-off only)
        if (!gateOn) {
          tf = tailFadeGain(v.tail, sampleRate, v.fadeSec);
          if (tf <= 0) { done = true; break; }
          v.tail++;
        }
        const li = v.loopInfo;
        let s0, s1;
        if (li.mode === 'oneshot') {
          if (v.pos >= d0.length - 1) { done = true; break; } // sample ended (gate or tail)
          s0 = fetchSample(d0, v.pos); s1 = fetchSample(d1, v.pos);
        } else { // 'smpl': authored WAV smpl loop [loopStart, loopEnd)
          const S = li.loopStart, E = li.loopEnd;
          if (gateOn && v.pos >= E) v.pos = S + (v.pos - E); // wrap inside the gate
          if (!gateOn && v.pos >= E - 1) { done = true; break; } // key off: stop at end of pass (rule D)
          if (v.pos >= E) v.pos = S + (v.pos - E);
          s0 = fetchSample(d0, v.pos);
          s1 = fetchSample(d1, v.pos);
        }
        let g = tf;
        if (v.envState) g *= stepPcmEnv(v.envState, gateOn, dt);
        const vl = s0 * v.gainL * g * 0.8 * mg;
        const vr = s1 * v.gainR * g * 0.8 * mg;
        outL[f] += vl;
        outR[f] += vr;
        if (fxDry) { fxDry.L[f] += vl; fxDry.R[f] += vr; } // EF send = post-gain dry
        v.pos += v.rate;
      }
      if (done) this.voices.splice(vi, 1);
    }
    for (const fx of this.spwFx.values()) fx.process(outL, outR, frames);
  }
  // Dispatch every op due at global frame <= upto, wrapping each
  // channel at its own end-of-data as the genuine sequencer does:
  // when a channel's ops are exhausted and the playhead reaches its
  // endFrame, a looping channel jumps back to its loop point (its
  // offset advances by one period and dispatch continues into the
  // next cycle — the EOD ops at endFrame fire first, then the
  // loop-segment ops that share the seam frame), and a non-looping
  // channel is done. Voices and chip state are NOT touched by a
  // wrap: SPW tails ring across the seam and are cut by the next
  // note-on on their channel, as on the genuine path.
  advance(upto) {
    for (const st of this.channels) {
      if (st.done) continue;
      for (;;) {
        while (st.idx < st.ops.length && st.ops[st.idx].at + st.offset <= upto)
          this.dispatch(st.ops[st.idx++]);
        if (st.idx < st.ops.length) break; // next op is in the future
        if (upto - st.offset < st.endFrame) break; // trailing rest until EOD
        if (!st.hasLoop) { st.done = true; break; }
        st.offset += st.periodFrames;
        st.idx = st.loopIdx;
        if (st === this.progressCh) this.port.postMessage({ type: 'looped' });
        // loop: the next cycle's first ops may already be due
      }
    }
  }
  anyChannelActive() {
    for (const st of this.channels) if (!st.done) return true;
    return false;
  }
  process(inputs, outputs) {
    const out = outputs[0];
    const outL = out[0], outR = out[1] || out[0];
    if (!this.playing || !this.ready) return true;
    let rendered = 0;
    const blockEnd = this.frame + outL.length;
    while (rendered < outL.length) {
      const now = this.frame + rendered;
      // Next segment boundary: the earliest pending op (or pending
      // wrap) across all channels, or the end of the block.
      let nextAt = blockEnd;
      for (const st of this.channels) {
        if (st.done) continue;
        if (st.idx < st.ops.length) {
          const t = st.ops[st.idx].at + st.offset;
          if (t < nextAt) nextAt = Math.max(t, now);
        } else if (st.hasLoop) {
          const w = st.offset + st.endFrame;
          if (w < nextAt) nextAt = Math.max(w, now);
        }
      }
      const segLen = nextAt - now;
      if (segLen > 0) {
        const segL = outL.subarray(rendered, rendered + segLen);
        const segR = outR.subarray(rendered, rendered + segLen);
        // render into temp then copy (cores add into buffers)
        const tL = new Float32Array(segLen), tR = new Float32Array(segLen);
        for (const [mod, { core }] of this.cores) {
          if (!core) continue;
          const g = this.effGain(mod);
          if (g === 1) { core.render(tL, tR, segLen); continue; }
          const cL = new Float32Array(segLen), cR = new Float32Array(segLen);
          core.render(cL, cR, segLen);
          for (let f = 0; f < segLen; f++) { tL[f] += cL[f] * g; tR[f] += cR[f] * g; }
        }
        this.renderVoices(tL, tR, segLen);
        for (let f = 0; f < segLen; f++) {
          segL[f] = Math.max(-1, Math.min(1, tL[f] * 0.6));
          segR[f] = Math.max(-1, Math.min(1, tR[f] * 0.6));
        }
        rendered += segLen;
      }
      this.advance(this.frame + rendered);
      if (segLen === 0 && !this.anyChannelActive()) break; // nothing left to dispatch or await
    }
    this.frame += outL.length;
    if ((this.frame & 0x3FFF) < outL.length) {
      // Position follows the longest channel: its local position
      // within its current cycle (wraps at its own loop point).
      let sec = this.frame / sampleRate;
      if (this.progressCh) {
        const local = Math.min(Math.max(this.frame - this.progressCh.offset, 0), this.progressCh.endFrame);
        sec = local / sampleRate;
      }
      this.port.postMessage({ type: 'progress', sec });
    }
    // The song ends only when EVERY channel has ended without
    // looping (the genuine end condition) and the last SPW voices
    // have rung out.
    if (!this.anyChannelActive() && this.voices.length === 0) {
      this.playing = false;
      this.port.postMessage({ type: 'ended' });
    }
    return true;
  }
}

registerProcessor('mmldrv-engine', MMLDrvEngine);
