// WAV export (v17, 2026-12-24): render the loaded song OFFLINE to
// a 16-bit PCM WAV, in the browser, without realtime playback.
//
// Rendering path — the REAL engine, driven headlessly:
// src/engine/worklet.js is an AudioWorkletProcessor class, but the
// class itself is environment-agnostic: it only needs the
// AudioWorklet globals (AudioWorkletProcessor / registerProcessor /
// sampleRate) to EXIST. The Node verification tools have always run
// it exactly this way (stub globals, feed the same init message
// src/app.js builds for realtime playback, pull 128-frame quanta).
// This module does the same on the main thread: install the stubs,
// dynamic-import worklet.js, capture the registered class, then
// render chunk by chunk, yielding to the event loop between chunks
// so the page stays responsive and progress can be painted.
//
// Why not OfflineAudioContext + AudioWorkletNode? The engine's
// init is async (WASM instantiation): until `ready` flips,
// process() emits silence. A realtime context hides that as a few
// inaudible ms at the start, but an offline context races through
// quanta as fast as process() returns, so an unbounded amount of
// leading silence could be baked in before the core is ready.
// Driving the class directly lets us WAIT for ready before the
// first quantum — the export is sample-identical to the verified
// player path (same init, same engine; only the channel streams
// are the one-pass form, workletChannels { loops: false }).
//
// Length policy: songs whose channels loop at their own ¥ points
// (the genuine per-channel loop model) would never end. v17
// exported one pass of every channel plus a release tail. v18
// (user proposal, 2026-12-24): a LOOP song exports as TWO loops
// — the engine renders its realtime loop form for a span of
// [first pass + one loop body] seconds (computed by app.js from
// the tempo map) — with a fade-out to zero over the last seconds
// of the file. Non-loop songs keep the v17 behaviour (one pass +
// release tail, trimmed back to digital silence).
// Module balance: whatever the init message carries — app.js
// passes the CURRENT user slider gains (userGainsForInit), so the
// file sounds like the mix the user is hearing. The master volume
// slider is a monitoring control and is NOT baked in.

import { APP_VERSION } from './version.js?v=v28';

// Generation marker (v19, 2026-12-25): app.js compares this
// against its own APP_VERSION at startup and again before every
// export. A stale copy of this module — an older file's content
// left on the server by a partial upload, or one still held by a
// never-reloaded tab — lacks the marker or carries an older
// version. In the v18 incident exactly that mix silently turned
// the 2-loop export into a one-pass file under a "2 loops"
// success log (the render code itself was correct in every
// verifiable copy); the marker makes the mix loud and blocking
// instead of plausible-looking.
export const WAV_EXPORT_MODULE_VERSION = APP_VERSION;

export const EXPORT_SAMPLE_RATE = 44100;
// Render pad after the last channel end, before trimming: covers
// FM release, the SPW key-off tail fades (<= 0.3 s) and the SPW EF
// echo (<= 999 ms delay + feedback decay).
export const EXPORT_TAIL_SEC = 3;
// Trailing trim: keep everything down to the last frame above this
// level (about -80 dBFS, a few int16 LSBs), plus a small margin.
const TRIM_THRESHOLD = 1e-4;
const TRIM_MARGIN_SEC = 0.1;
// Fade-out cap for loop songs (v18): at most this many seconds,
// and at most a quarter of the whole export, so a short loop song
// is not mostly fade. app.js applies the same rule when it picks
// the value it passes in; the constant lives here so the policy
// has one home.
export const EXPORT_FADE_MAX_SEC = 5;
export function fadeSecondsFor(totalSeconds) {
  return Math.min(EXPORT_FADE_MAX_SEC, totalSeconds / 4);
}

// Loop-export budget (v21): generalises the v18 two-loop rule to
// N loops, shared by the WAV export (app.js) and the video export
// (src/video-export.js) so both always agree on length. A song
// whose channels loop at their own ¥ points renders its realtime
// loop form for [first pass + (loops-1) x loop body] seconds; the
// loop body starts at the earliest channel loop point and its
// length comes from the tempo map. The fade (when enabled) covers
// the last fadeSecondsFor(total) seconds. With the defaults
// (loops: 2, fade: true) the result is EXACTLY the v18 values.
// `tickToSecFn` is the compiler's tickToSec (passed in to keep
// this module free of a compiler import cycle).
export function loopBudget(song, built, tickToSecFn, { loops = 2, fade = true } = {}) {
  const loopChans = song.channels.filter(
    c => c.loopTick !== null && c.loopTick !== undefined && c.totalTicks > c.loopTick);
  const songSec = tickToSecFn(song, built.totalTicks);
  if (!loopChans.length)
    return { hasLoop: false, songSec, spanSec: 0, maxSeconds: null, fadeSeconds: 0, totalSec: songSec };
  const loopStartTick = Math.min(...loopChans.map(c => c.loopTick));
  const spanSec = songSec - tickToSecFn(song, loopStartTick);
  const totalSec = songSec + spanSec * (Math.max(1, loops) - 1);
  return {
    hasLoop: true, songSec, spanSec, loopStartTick,
    maxSeconds: totalSec,
    fadeSeconds: fade ? fadeSecondsFor(totalSec) : 0,
    totalSec,
  };
}

let engineClassPromise = null;

// Install the minimal AudioWorklet globals worklet.js needs and
// dynamic-import it, returning the registered processor class.
// Only ever called from the main thread / Node — never inside a
// real AudioWorkletGlobalScope (nothing imports this module there).
export function loadEngineClass(sampleRate = EXPORT_SAMPLE_RATE) {
  if (!engineClassPromise) {
    engineClassPromise = (async () => {
      if (typeof globalThis.AudioWorkletProcessor === 'undefined') {
        globalThis.AudioWorkletProcessor = class {
          constructor() {
            this.port = {
              onmessage: null,
              postMessage: (msg) => { this._posted.push(msg); },
            };
            this._posted = [];
          }
        };
      }
      if (typeof globalThis.sampleRate === 'undefined')
        globalThis.sampleRate = sampleRate;
      let captured = null;
      const prevRegister = globalThis.registerProcessor;
      globalThis.registerProcessor = (name, cls) => { captured = cls; };
      try {
        await import('./worklet.js?v=v28');
      } finally {
        if (prevRegister !== undefined) globalThis.registerProcessor = prevRegister;
        else delete globalThis.registerProcessor;
      }
      if (!captured) throw new Error('WAV書き出し: エンジンが登録されませんでした');
      return captured;
    })();
  }
  return engineClassPromise;
}

// Render a song to float PCM. `init` is the exact worklet init
// message. Without maxSeconds the channels are expected in
// one-pass form and the render runs to the song end plus the
// release tail pad. With maxSeconds (loop songs, v18) the
// channels carry their realtime loop points and the render runs
// for exactly that many seconds — the engine never ends on its
// own, so the budget is the only stop.
// Resolves { left, right, songFrames, targetFrames } with
// songFrames = the engine's own totalFrames (tempo-map length of
// totalTicks, i.e. ONE pass) and targetFrames = the number of
// frames actually rendered.
export async function renderSongToPcm({
  ProcessorClass, init,
  sampleRate = EXPORT_SAMPLE_RATE, tailSec = EXPORT_TAIL_SEC,
  maxSeconds = null,
  onProgress = null, yieldControl = null,
}) {
  const yieldNow = yieldControl || (() => new Promise(r => setTimeout(r, 0)));
  const proc = new ProcessorClass();
  proc.port.onmessage({ data: init });
  for (let i = 0; i < 10000 && !proc.ready; i++) await yieldNow();
  if (!proc.ready) throw new Error('WAV書き出し: エンジンの準備ができませんでした');
  const songFrames = proc.totalFrames;
  const targetFrames = maxSeconds != null
    ? Math.round(maxSeconds * sampleRate)
    : songFrames + Math.round(tailSec * sampleRate);
  const left = new Float32Array(targetFrames);
  const right = new Float32Array(targetFrames);
  proc.port.onmessage({ data: { type: 'play' } });
  const QUANTUM = 128;      // the engine's native block size
  const SLICE_QUANTA = 32;  // 4096 frames between progress/yield
  const qL = new Float32Array(QUANTUM), qR = new Float32Array(QUANTUM);
  let frame = 0, quanta = 0;
  while (frame < targetFrames) {
    qL.fill(0); qR.fill(0);
    proc.process([], [[qL, qR]]);
    const take = Math.min(QUANTUM, targetFrames - frame);
    left.set(qL.subarray(0, take), frame);
    right.set(qR.subarray(0, take), frame);
    frame += QUANTUM;
    quanta++;
    // The engine posts 'ended' only when every channel has ended
    // AND the last voices have rung out; past the song end the
    // remaining pad is then guaranteed silence, so stop early.
    if (!proc.playing && proc.frame >= songFrames) break;
    if (quanta % SLICE_QUANTA === 0) {
      if (onProgress) onProgress(Math.min(1, frame / targetFrames));
      await yieldNow();
    }
  }
  if (onProgress) onProgress(1);
  return { left, right, songFrames, targetFrames };
}

// Length of the audible part: the song itself, extended to the
// last frame above the trim threshold (+ margin), never beyond
// the rendered pad and never shorter than the song.
export function audibleFrames(left, right, songFrames, sampleRate = EXPORT_SAMPLE_RATE) {
  let last = -1;
  for (let i = left.length - 1; i >= songFrames; i--) {
    if (Math.abs(left[i]) > TRIM_THRESHOLD || Math.abs(right[i]) > TRIM_THRESHOLD) { last = i; break; }
  }
  if (last < 0) return songFrames;
  return Math.min(left.length, Math.max(songFrames, last + 1 + Math.round(TRIM_MARGIN_SEC * sampleRate)));
}

// Apply a fade-out to zero over the last fadeFrames of the
// buffer, in place. Raised-cosine (Hann-out) curve: gain 1 at the
// fade start, 0 at the very last frame, with zero slope at both
// ends so the fade itself introduces no click.
export function applyFadeOut(left, right, frames, fadeFrames) {
  const n = Math.max(0, Math.min(Math.round(fadeFrames), frames));
  if (n <= 0) return 0;
  const start = frames - n;
  for (let i = 0; i < n; i++) {
    const g = 0.5 * (1 + Math.cos(Math.PI * (i + 1) / n));
    left[start + i] *= g;
    right[start + i] *= g;
  }
  return n;
}

// Encode float stereo PCM as a 16-bit PCM WAV (44-byte header).
export function encodeWav16(left, right, frames, sampleRate = EXPORT_SAMPLE_RATE) {
  const dataBytes = frames * 4;
  const out = new Uint8Array(44 + dataBytes);
  const v = new DataView(out.buffer);
  const wstr = (off, s) => { for (let i = 0; i < s.length; i++) v.setUint8(off + i, s.charCodeAt(i)); };
  wstr(0, 'RIFF'); v.setUint32(4, 36 + dataBytes, true); wstr(8, 'WAVE');
  wstr(12, 'fmt '); v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);            // PCM
  v.setUint16(22, 2, true);            // stereo
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * 4, true);
  v.setUint16(32, 4, true);            // block align
  v.setUint16(34, 16, true);           // bits per sample
  wstr(36, 'data'); v.setUint32(40, dataBytes, true);
  for (let i = 0; i < frames; i++) {
    const l = Math.max(-1, Math.min(1, left[i]));
    const r = Math.max(-1, Math.min(1, right[i]));
    v.setInt16(44 + i * 4, Math.round(l < 0 ? l * 32768 : l * 32767), true);
    v.setInt16(44 + i * 4 + 2, Math.round(r < 0 ? r * 32768 : r * 32767), true);
  }
  return out;
}

// Full export: load the engine class, render, finish, encode.
// Non-loop songs: one pass, tail pad trimmed to the audible end.
// Loop songs (maxSeconds + fadeSeconds given): the render is
// exactly maxSeconds long, the last fadeSeconds fade to zero,
// and NO audible trim is applied (the fade defines the end).
// Returns { bytes, frames, seconds, songSeconds, peak,
// fadeSeconds, twoLoops } — songSeconds is always the ONE-pass
// length, fadeSeconds the fade actually applied (0 for one-pass
// exports), twoLoops whether this was a loop export.
export async function renderSongToWav({
  init, sampleRate = EXPORT_SAMPLE_RATE, tailSec = EXPORT_TAIL_SEC,
  maxSeconds = null, fadeSeconds = 0,
  onProgress = null, yieldControl = null,
}) {
  const ProcessorClass = await loadEngineClass(sampleRate);
  const { left, right, songFrames, targetFrames } = await renderSongToPcm({
    ProcessorClass, init, sampleRate, tailSec, maxSeconds, onProgress, yieldControl,
  });
  let frames, appliedFadeSec = 0;
  if (maxSeconds != null) {
    frames = targetFrames;
    const faded = applyFadeOut(left, right, frames, Math.round(fadeSeconds * sampleRate));
    appliedFadeSec = faded / sampleRate;
  } else {
    frames = audibleFrames(left, right, songFrames, sampleRate);
  }
  let peak = 0;
  for (let i = 0; i < frames; i++) {
    const a = Math.abs(left[i]), b = Math.abs(right[i]);
    if (a > peak) peak = a;
    if (b > peak) peak = b;
  }
  const bytes = encodeWav16(left, right, frames, sampleRate);
  return {
    bytes, frames,
    seconds: frames / sampleRate,
    songSeconds: songFrames / sampleRate,
    peak,
    fadeSeconds: appliedFadeSec,
    twoLoops: maxSeconds != null,
  };
}
