// Song preparation shared by the browser UI (src/app.js) and the
// headless verification tools: compile MML text, build the
// per-channel op streams, and resolve the SPW samples the song
// references against a store of user-supplied files. No DOM /
// Web Audio dependencies.
//
// Sample store shape: Map<lowercase file name, { name, data }> where
// data is an ArrayBuffer (browser) or Buffer (Node) holding the raw
// .wav / .mpd file bytes.

import { compileMML } from './compiler.js?v=v36';
import { buildSongOps } from './song-builder.js?v=v36';
import { decodeSampleFile } from './mpd.js?v=v36';
import { convertSampleForAdpcm } from './adpcm.js?v=v36';
import { sppcmNoiseSample } from './sppcm-device.js?v=v36';

// Compile + build. Throws on hard failures; soft problems are in
// song.diagnostics (unsupported-command counts and notes).
export function compileSong(mmlText) {
  const song = compileMML(mmlText);
  const built = buildSongOps(song);
  return { song, built };
}

// Classify a user-picked file by extension, case-insensitively
// (TEST.MML / KICK.WAV / PACK.ZIP behave like their lowercase
// spellings). Anything that is not a sample or a ZIP is treated as
// MML text; if it then fails to compile, loadMMLText logs the
// reason. The file inputs carry no accept= filter because iPad
// Safari grays out files whose extension spelling is not listed
// verbatim (e.g. uppercase .MML), so selection must stay
// unrestricted and classification happens here instead.
export function classifyInputFile(name) {
  if (/\.zip$/i.test(name)) return 'zip';
  if (/\.(wav|mpd)$/i.test(name)) return 'sample';
  return 'mml';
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
  // @w wavetables (v32): the SPW/SPPCM drivers reference them as
  // synthetic samples named "@w<n>". The genuine driver uploads
  // the 32 signed bytes as a 16-bit stereo table (value x 256,
  // size 32, loop point 0) and plays it at the absolute rate
  // trunc(32 * hz); here the table becomes a looping sample whose
  // declared rate is 32 * hz(baseMidi 60) = 8371.2, so the SPW
  // voice model's ratio playback lands on the same absolute rate
  // (and the SPPCM device adapter ingests it as a normal sample).
  for (const [num, wave] of Object.entries(song.waves || {})) {
    const ch0 = new Float32Array(32), ch1 = new Float32Array(32);
    for (let i = 0; i < 32; i++) { const v = (wave[i] || 0) / 128; ch0[i] = v; ch1[i] = v; }
    sampleData['@w' + num] = { ch0, ch1, rate: 8371.2, loop: { start: 0, end: 32 }, bits: 16, chs: 2 };
  }
  // @t tone-table waveforms (v34 R14/R28): the genuine
  // changeTone fallback -- an SPW/SPPCM tone number with no P
  // sample (and no @w) plays the first 32 bytes of its tone
  // parameter record (storage order [AL, FB, OP1 x11, OP2 x11,
  // OP3 x8], the record's leading 2-byte number excluded) as a
  // waveform at the same fixed rate as @w. Synthesized for every
  // tone without an @w; the drivers consult it only after P and
  // @w, per module, exactly like the genuine lookup.
  for (const [num, tone] of Object.entries(song.tones || {})) {
    if ((song.waves || {})[num]) continue;
    const bytes = [tone.al || 0, tone.fb || 0];
    for (const op of (tone.ops || [])) for (const v of op) bytes.push(v || 0);
    if (bytes.length < 32) continue;
    const ch0 = new Float32Array(32), ch1 = new Float32Array(32);
    for (let i = 0; i < 32; i++) {
      const b = bytes[i] > 127 ? bytes[i] - 256 : bytes[i];
      const v = b / 128; ch0[i] = v; ch1[i] = v;
    }
    sampleData['@t' + num] = { ch0, ch1, rate: 8371.2, loop: { start: 0, end: 32 }, bits: 16, chs: 2 };
  }
  // @noise<mode> tables (v34 R14): the SPPCM device's generated
  // noise tables for M3/M4/M5, exposed as looping samples so the
  // SPW VOICE path can sound noise modes too (the device path
  // uses sppcmNoise ops and never looks these up). Same fixed
  // rate as @w, so ratio playback equals trunc(32 * hz).
  for (const mode of [3, 4, 5]) {
    const ns = sppcmNoiseSample(mode);
    if (!ns) continue;
    const ch0 = new Float32Array(ns.frames), ch1 = new Float32Array(ns.frames);
    for (let i = 0; i < ns.frames; i++) { ch0[i] = ns.data[i * 2] / 32768; ch1[i] = ns.data[i * 2 + 1] / 32768; }
    sampleData['@noise' + mode] = { ch0, ch1, rate: 8371.2, loop: { start: 0, end: ns.frames }, bits: 16, chs: 2 };
  }
  // YM2610 (v30): samples referenced by a YM2610 module are
  // converted to ADPCM at load, exactly as the genuine driver
  // converts them in setPcmData — bank 1 entries to ADPCM-A
  // (18500 Hz), bank 0 entries to ADPCM-B (32000 Hz). The
  // payloads ride on the sample record (sampleData[file].adpcm =
  // { a, b }) into the worklet's sample store. A sample the
  // converter rejects (non-16-bit) gets a null payload and stays
  // silent on the ADPCM channels, as on the genuine path.
  const opnBModules = new Set(
    Object.entries(song.modules)
      .filter(([, chip]) => (chip || '').toUpperCase() === 'YM2610')
      .map(([mod]) => mod));
  if (opnBModules.size) {
    for (const [mod, table] of Object.entries(song.pcm)) {
      if (!opnBModules.has(mod)) continue;
      for (const pcm of Object.values(table)) {
        const s = sampleData[pcm.file];
        if (!s) continue;
        s.adpcm = s.adpcm || {};
        if (pcm.bank === 1 && !('a' in s.adpcm)) s.adpcm.a = convertSampleForAdpcm(s, 18500);
        if ((pcm.bank ?? 0) === 0 && !('b' in s.adpcm)) s.adpcm.b = convertSampleForAdpcm(s, 32000);
      }
    }
  }
  return { sampleData, missing, status };
}

// The store entries a song actually uses, deduplicated, in
// first-reference order: references resolved 'ok' contribute their
// own store entry, '.mpd' references resolved through a '.wav' twin
// contribute the TWIN's entry (that is the file that would sound).
// Unresolvable / undecodable references contribute nothing. Used by
// the UI's used-sample marks (●) and the MML+PCM bundle download.
export function usedSampleEntries(song, store) {
  const { status } = resolveSamples(song, store);
  const seen = new Set();
  const out = [];
  for (const s of status) {
    const key = s.state === 'ok' ? s.file.toLowerCase()
      : s.state === 'twin' ? s.via.toLowerCase() : null;
    if (!key || seen.has(key)) continue;
    const entry = store.get(key);
    if (entry) { seen.add(key); out.push(entry); }
  }
  return out;
}

// Per-channel op streams for the worklet init message — the
// player's loop model IS the genuine driver's (third_party/
// mmldrv2src chipdrv/mmldrv.cpp): the ¥ command
// (MMLDRV_CMD_LOOP) records a PER-CHANNEL loop point, and at each
// channel's own end-of-data (MMLDRV_CMD_EOD) the sequencer jumps
// back to it immediately. Channels therefore loop independently,
// each with period (its totalTicks - its loopTick); a channel with
// no loop point stops at its end and stays silent, and the song
// ends only when every channel has ended without looping.
//
// The worklet keeps one playback position per entry returned here
// and wraps each stream at its own end, so songs whose channels
// have unrelated periods (e.g. POINT_OF_NO_RETURN: most channels
// period 73,728 ticks, four channels period 350,208, six more
// period 69,696 — no usable common period) loop exactly as the
// genuine driver plays them. The two earlier merged-stream models
// are retired: repeating the most common period from tick 0 only
// worked when every loop point sat at ~0 (VALKEN), and the
// T_max / steady-state-window construction (computeLoop) fell back
// to the single longest period when the periods had no usable LCM,
// silencing every shorter channel after its first pass.
//
// Each entry: { module, ch, ops, loopStartTick, endTick } where
// loopStartTick is the channel's ¥ point (null = no loop) and
// endTick its own totalTicks. With { loops: false } every
// loopStartTick is null — the one-pass form the offline
// verification renders use (looping is orthogonal to what they
// check). Module-level one-shot ops (buildSongOps' setupOps, e.g.
// the YM2608 0x29 writes) travel separately in the init message
// and never loop.
export function workletChannels(song, built, { loops = true } = {}) {
  const meta = new Map(song.channels.map(c => [`${c.module}:${c.ch}`, c]));
  const out = [];
  for (const co of built.channelOps || []) {
    const ch = meta.get(`${co.module}:${co.ch}`);
    const endTick = ch ? ch.totalTicks : (co.ops.length ? co.ops[co.ops.length - 1].tick : 0);
    const loopStartTick = loops && ch && ch.loopTick !== null && ch.loopTick !== undefined && ch.totalTicks > ch.loopTick
      ? ch.loopTick : null;
    const entry = { module: co.module, ch: co.ch, ops: co.ops, loopStartTick, endTick };
    // v34 R01 (J fast-forward): the compiler computed each
    // channel's audible start. State ops (EF / SPPCM EF / H-M
    // registers) before the start point still took effect
    // during the genuine fast-forward, so they are retimed to
    // the start tick (on COPIES -- the built stream is shared);
    // note/key ops before it stay in the stream and are simply
    // never reached, because the worklet starts past them.
    if (ch && ch.jumpStartTick !== undefined && ch.jumpStartTick !== null) {
      entry.jumpStartTick = ch.jumpStartTick;
      entry.ops = co.ops.map(op => (op.tick < ch.jumpStartTick
        && (op.type === 'ef' || op.type === 'sppcmEf' || op.type === 'sppcmReg'))
        ? { ...op, tick: ch.jumpStartTick } : op);
    } else if (ch && ch.jumpDone) entry.jumpDone = true;
    out.push(entry);
  }
  return out;
}

// The samples object for the worklet init message. `loop` MUST be
// carried over: the worklet's spwLoopInfo() reads s.loop (WAV smpl
// chunk) to loop sustained samples; dropping it makes the player
// treat them as one-shots (bug fixed 2026-12-22).
export function workletSamples(sampleData) {
  const samples = {};
  for (const [file, s] of Object.entries(sampleData))
    samples[file] = {
      ch0: s.ch0, ch1: s.ch1, rate: s.rate, loop: s.loop,
      bits: s.bits, chs: s.chs, // SPPCM device / ADPCM conversion (v30)
      adpcm: s.adpcm, // YM2610 payloads, attached by resolveSamples (v30)
    };
  return samples;
}
