// Song preparation shared by the browser UI (src/app.js) and the
// headless verification tools: compile MML text, build the merged op
// stream, and resolve the SPW samples the song references against a
// store of user-supplied files. No DOM / Web Audio dependencies.
//
// Sample store shape: Map<lowercase file name, { name, data }> where
// data is an ArrayBuffer (browser) or Buffer (Node) holding the raw
// .wav / .mpd file bytes.

import { compileMML } from './compiler.js';
import { buildSongOps } from './song-builder.js';
import { decodeSampleFile } from './mpd.js';

// Compile + build. Throws on hard failures; soft problems are in
// song.diagnostics (unsupported-command counts and notes).
export function compileSong(mmlText) {
  const song = compileMML(mmlText);
  const built = buildSongOps(song);
  return { song, built };
}

// The sample files a song references (from its P commands), in
// first-reference order.
export function referencedSamples(song) {
  const out = [];
  const seen = new Set();
  for (const table of Object.values(song.pcm))
    for (const pcm of Object.values(table))
      if (!seen.has(pcm.file)) { seen.add(pcm.file); out.push(pcm.file); }
  return out;
}

// Resolve referenced samples against the store. A referenced .mpd
// with no file falls back to a same-stem .wav twin (the testdata
// sets ship both). Returns decoded sampleData keyed by the REFERENCED
// file name (as the worklet expects), the list of missing files, and
// a per-file status list for the UI.
export function resolveSamples(song, store) {
  const sampleData = {};
  const missing = [];
  const status = [];
  for (const file of referencedSamples(song)) {
    let entry = store.get(file.toLowerCase());
    let useName = file;
    if (!entry && /\.mpd$/i.test(file)) {
      const twin = file.replace(/\.mpd$/i, '.wav');
      const twinEntry = store.get(twin.toLowerCase());
      if (twinEntry) { entry = twinEntry; useName = twin; }
    }
    if (!entry) { missing.push(file); status.push({ file, state: 'missing' }); continue; }
    try {
      sampleData[file] = decodeSampleFile(entry.data, useName);
      status.push({ file, state: useName !== file ? 'twin' : 'ok', via: useName !== file ? useName : undefined });
    } catch (e) {
      missing.push(file);
      status.push({ file, state: 'error', error: e.message });
    }
  }
  return { sampleData, missing, status };
}

// Song loop PERIOD in ticks, following the genuine driver
// (third_party/mmldrv2src chipdrv/mmldrv.cpp): the ¥ command
// (MMLDRV_CMD_LOOP) records a PER-CHANNEL loop point, and at each
// channel's end-of-data (MMLDRV_CMD_EOD) the sequencer jumps back
// to it immediately, resetting nothing else. A channel's loop
// period is therefore (its totalTicks - its loopTick), and in a
// well-formed song every channel agrees on it — VALKEN: 28416
// ticks on all 29 channels, although the channel TOTALS differ
// (28416 / 28452 / 28560; the differences are pre-loop rests in
// the offset/delayed channels). Because all periods are equal,
// the merged op stream is exactly periodic with that period:
// every op at tick X recurs at X + period (VALKEN's stream even
// carries no ops beyond tick 28416; the 28560 max total is pure
// trailing rest). The player therefore loops by PERIOD. The old
// convention (most-common loop tick = 0, loop end = max total
// 28560) made every VALKEN cycle 144 ticks (0.33 s at t136) too
// long — dead time the user heard as a gap at the loop seam
// (2026-12-22; measured in tools/measure-loop-gap.mjs).
// Returns the most common per-channel period, or null when no
// channel carries a loop point (the song does not loop).
export function computeLoopPeriod(song) {
  const counts = new Map();
  for (const ch of song.channels) {
    if (ch.loopTick === null || ch.loopTick === undefined) continue;
    const period = ch.totalTicks - ch.loopTick;
    if (period > 0) counts.set(period, (counts.get(period) || 0) + 1);
  }
  let period = null, best = 0;
  for (const [p, c] of counts) if (c > best) { best = c; period = p; }
  return period;
}

// The samples object for the worklet init message. `loop` MUST be
// carried over: the worklet's spwLoopInfo() reads s.loop (WAV smpl
// chunk) to loop sustained samples; dropping it makes the player
// treat them as one-shots (bug fixed 2026-12-22).
export function workletSamples(sampleData) {
  const samples = {};
  for (const [file, s] of Object.entries(sampleData))
    samples[file] = { ch0: s.ch0, ch1: s.ch1, rate: s.rate, loop: s.loop };
  return samples;
}
