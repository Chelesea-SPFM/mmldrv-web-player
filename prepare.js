// Song preparation shared by the browser UI (src/app.js) and the
// headless verification tools: compile MML text, build the merged op
// stream, and resolve the SPW samples the song references against a
// store of user-supplied files. No DOM / Web Audio dependencies.
//
// Sample store shape: Map<lowercase file name, { name, data }> where
// data is an ArrayBuffer (browser) or Buffer (Node) holding the raw
// .wav / .mpd file bytes.

import { compileMML } from './mml/compiler.js';
import { buildSongOps } from './engine/song-builder.js';
import { decodeSampleFile } from './engine/mpd.js';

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

// Most common channel loop tick (the app's loop-point convention).
export function computeLoopTick(song) {
  const counts = new Map();
  for (const ch of song.channels)
    if (ch.loopTick !== null && ch.loopTick !== undefined)
      counts.set(ch.loopTick, (counts.get(ch.loopTick) || 0) + 1);
  let loopTick = null, best = 0;
  for (const [t, c] of counts) if (c > best) { best = c; loopTick = t; }
  return loopTick;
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
