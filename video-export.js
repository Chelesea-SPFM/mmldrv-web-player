// Video export (v21, 2026-12-25): render the loaded song to an
// MP4 (H.264 + AAC) entirely in the browser — WebCodecs encoders
// plus the project's own minimal muxer (src/mp4-muxer.js). No
// external packages, no CDN, no bundled libraries.
//
// Audio: the EXACT offline render the WAV export produces
// (src/wav-export.js renderSongToPcm driven by the same init
// message, same loop budget via loopBudget, same fade rule), so
// the soundtrack is sample-identical to the WAV file for the
// same settings. The video track is drawn frame by frame from
// that rendered PCM (per-frame FFT spectrum / waveform) and from
// the compiled channel note timeline (CH grid), then encoded
// sequentially with encoder backpressure — a long song at
// FullHD/60fps never holds more than a few unencoded frames.
//
// Structure: everything except the final encode pass is pure and
// Node-testable (FFT bands, waveform, channel states, frame
// drawing against any Canvas2D-like context, timeline planning).
// The encode pass itself needs WebCodecs, which Node does not
// have: webCodecsAvailable() reports it and exportSongToMp4
// refuses with a clear error when unavailable (the UI disables
// the video tab in that case; the player itself keeps working).
//
// v22 fix (2026-12-25, field report: "the exported MP4 has video
// but no sound"): the AAC encoder configuration now requests the
// RAW AAC bitstream format — see audioEncoderConfig below. v21
// configured the AudioEncoder without the `aac.format`
// extension, whose default is 'adts', so Chrome emitted
// ADTS-framed chunks and the muxer stored them verbatim as MP4
// samples. MP4 samples must be raw access units, so no player
// could decode the audio track: the file looked successful
// (chunks existed, all boxes valid) yet played silent. The
// output callback also strips ADTS framing defensively, the
// encoder configs are preflighted with isConfigSupported, and
// exportSongToMp4 refuses to hand back a file whose audio track
// is empty or grossly shorter than the video (assertExportComplete).
//
// v24 (2026-12-25): the "unified" style — the all-in design the
// user approved from the style-proposal Space — becomes the
// default video style. One 16:9 frame integrates a falling-note
// piano roll with a glowing keyboard (left/centre, the lead),
// a phosphor-green oscilloscope and a per-channel LED monitor
// (right column, the accents), a neon spectrum band across the
// bottom (the base) and the loop-aware progress bar + song info.
// Note occurrences are expanded onto the EXPORT timeline by
// buildRollNotes using the same loop budget as the audio, so
// the second and later loop passes show their notes exactly
// when they sound. Muted / solo-excluded modules (options.
// moduleMuted, from the mixer's effective gains) draw greyed in
// the roll and the monitor, matching what the soundtrack does.
// The MP4 muxer, the audio path, the loop rule and the
// completion guard are untouched by this style.
//
// v37 (2027-01-02): every MP4 export now opens with an eyecatch
// (title card) of about 2.5 s BEFORE the song starts — the
// design the user approved from the proposal mock (dark field,
// neon frame, "WEB版 MMLDRV PLAYER" brand line, the glowing song
// title in the centre, a divider and the chip names under it,
// spectrum-style bars along the bottom). The eyecatch is silent:
// the soundtrack gains the same length of leading silence, so
// the song's audio starts exactly when the main visuals do and
// A/V sync is preserved. Total length = eyecatch + the previous
// main length; the loop budget and the tail fade apply to the
// main part only, and the WAV export is unaffected. The title
// comes from the compiled song's |"..." header, else the loaded
// file name without its extension (resolveEyecatchTitle).

import { APP_VERSION } from './version.js?v=v37';
import {
  EXPORT_SAMPLE_RATE, loadEngineClass, renderSongToPcm,
  applyFadeOut, audibleFrames, loopBudget,
} from './wav-export.js?v=v37';
import { Mp4Muxer } from './mp4-muxer.js?v=v37';
import { tickToSec } from './compiler.js?v=v37';

// Generation marker (same pattern as wav-export, v19): app.js
// compares this against its own APP_VERSION before every video
// export, so a stale copy of this module mixed into a newer page
// (partial upload / never-reloaded tab) aborts loudly instead of
// producing a plausible-looking wrong file.
export const VIDEO_EXPORT_MODULE_VERSION = APP_VERSION;

export const VIDEO_STYLES = ['unified', 'spectrum', 'wave', 'grid'];
export const VIDEO_STYLE_LABELS = {
  unified: '統合デザイン', spectrum: 'SPECTRUM', wave: 'WAVEFORM', grid: 'CH GRID',
};

export function webCodecsAvailable() {
  return typeof VideoEncoder !== 'undefined'
    && typeof AudioEncoder !== 'undefined'
    && typeof VideoFrame !== 'undefined'
    && typeof AudioData !== 'undefined';
}

// H.264 codec string (High profile) with the smallest level that
// covers the requested size/rate.
export function avcCodecString(width, height, fps) {
  const mbPerSec = Math.ceil(width / 16) * Math.ceil(height / 16) * fps;
  let level = 0x33; // 5.1 fallback
  if (width <= 1280 && height <= 720 && fps <= 30 && mbPerSec <= 3600 * 30) level = 0x1f; // 3.1
  else if (width <= 1280 && height <= 720 && fps <= 60) level = 0x20;                     // 3.2
  else if (width <= 1920 && height <= 1080 && fps <= 30) level = 0x28;                    // 4.0
  else if (width <= 1920 && height <= 1080 && fps <= 60) level = 0x2a;                    // 4.2
  return 'avc1.6400' + level.toString(16).padStart(2, '0');
}

// Suggested encoder bitrates (bits/sec) per resolution/rate —
// also what the panel's size estimate is computed from.
export function videoBitrateFor(width, height, fps) {
  const fhd = width >= 1920;
  if (fhd) return fps > 30 ? 12000000 : 8000000;
  return fps > 30 ? 8000000 : 5000000;
}
export const VIDEO_AUDIO_BITRATE = 192000;

// ---------- AAC encoder configuration / ADTS handling ----------
// The WebCodecs AAC registration extends AudioEncoderConfig with
// `aac: { format }`, and the DEFAULT format is 'adts': an encoder
// configured without it emits chunks that each carry an ADTS
// header (7 bytes, or 9 with CRC). MP4 audio samples must be RAW
// AAC access units, so the raw format has to be requested
// explicitly — this is the v22 root-cause fix. The configuration
// is a pure function so the verification can pin its shape.
export function audioEncoderConfig(sampleRate, channels, bitrate) {
  return {
    codec: 'mp4a.40.2',
    sampleRate,
    numberOfChannels: channels,
    bitrate,
    aac: { format: 'aac' },
  };
}

// Defensively strip ADTS framing from an encoded chunk. Walks
// whole ADTS frames while the 12-bit syncword (0xFFF) is present
// and returns the concatenated raw access units. Input that does
// not start with a valid ADTS sync — or whose frame lengths do
// not line up — is returned unchanged, so raw chunks pass through
// byte-identical. Returns { data, stripped, frames }.
export function stripAdtsFrames(bytes) {
  const unchanged = { data: bytes, stripped: false, frames: 0 };
  if (!bytes || bytes.length < 7) return unchanged;
  const isSync = (o) => bytes[o] === 0xff && (bytes[o + 1] & 0xf0) === 0xf0;
  if (!isSync(0)) return unchanged;
  const parts = [];
  let off = 0, frames = 0;
  while (off + 7 <= bytes.length && isSync(off)) {
    const headerLen = (bytes[off + 1] & 0x01) ? 7 : 9; // protection_absent ? no CRC : CRC16
    const frameLen = ((bytes[off + 3] & 0x03) << 11)
      | (bytes[off + 4] << 3) | ((bytes[off + 5] & 0xe0) >> 5);
    if (frameLen <= headerLen || off + frameLen > bytes.length) return unchanged;
    parts.push(bytes.subarray(off + headerLen, off + frameLen));
    off += frameLen;
    frames++;
  }
  if (!frames || off !== bytes.length) return unchanged;
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return { data: out, stripped: true, frames };
}

// Completion guard for the encode pass: a "successful" export
// must actually contain both tracks, and the audio the encoder
// reported (sum of its chunk durations) must cover the video's
// length. v21 had no such check, so an audio track players could
// not use still surfaced as a success; an empty or truncated one
// must fail loudly instead of producing a silent file.
export function assertExportComplete({ videoSamples, audioSamples, audioSeconds, videoSeconds }) {
  if (!videoSamples)
    throw new Error('動画書き出し: 映像がエンコードされませんでした（映像サンプル 0 件）');
  if (!audioSamples)
    throw new Error('動画書き出し: 音声がエンコードされませんでした（音声サンプル 0 件）。音のない動画は出力しません');
  if (Number.isFinite(audioSeconds) && Number.isFinite(videoSeconds)) {
    if (audioSeconds < videoSeconds - 0.5)
      throw new Error(`動画書き出し: 音声が映像より大幅に短くなっています（音声 ${audioSeconds.toFixed(2)} 秒 / 映像 ${videoSeconds.toFixed(2)} 秒）。音のない動画は出力しません`);
    if (audioSeconds > videoSeconds + 1.0)
      throw new Error(`動画書き出し: 音声が映像より大幅に長くなっています（音声 ${audioSeconds.toFixed(2)} 秒 / 映像 ${videoSeconds.toFixed(2)} 秒）`);
  }
}

// ---------- time helpers ----------
// Invert tickToSec by binary search (tempoMap-aware) — same
// approach as app.js's secToTick.
export function secToTick(song, sec) {
  let lo = 0, hi = song.totalTicks;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (tickToSec(song, mid) <= sec) lo = mid; else hi = mid - 1;
  }
  return lo;
}

// The tick a monitor/grid display should show at export time
// tSec. Inside the first pass it is the plain tempo-map tick;
// past the loop start the position wraps within the loop body
// (each channel really loops at its own period — a single
// playhead is necessarily an approximation, the same one the
// live player's progress channel makes).
export function displayTickAt(song, budget, tSec) {
  if (!budget || !budget.hasLoop) return secToTick(song, Math.max(0, tSec));
  const loopStartSec = tickToSec(song, budget.loopStartTick);
  if (tSec < loopStartSec) return secToTick(song, tSec);
  const pos = (tSec - loopStartSec) % budget.spanSec;
  return secToTick(song, loopStartSec + pos);
}

// ---------- spectrum / waveform analysis of rendered PCM ----------
// Iterative radix-2 FFT (in place, real input in `re`).
function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = -2 * Math.PI / len;
    const wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cwr = 1, cwi = 0;
      for (let j = 0; j < len / 2; j++) {
        const ur = re[i + j], ui = im[i + j];
        const vr = re[i + j + len / 2] * cwr - im[i + j + len / 2] * cwi;
        const vi = re[i + j + len / 2] * cwi + im[i + j + len / 2] * cwr;
        re[i + j] = ur + vr; im[i + j] = ui + vi;
        re[i + j + len / 2] = ur - vr; im[i + j + len / 2] = ui - vi;
        const nwr = cwr * wr - cwi * wi;
        cwi = cwr * wi + cwi * wr;
        cwr = nwr;
      }
    }
  }
}

const FFT_SIZE = 2048;
// 64 log-spaced bands (30 Hz .. 16 kHz) of the mono mix around
// centerFrame, Hann-windowed. Values are 0..1 display levels
// (-60 dB maps to 0, about +3 dB to 1).
export function computeBands(left, right, centerFrame, sampleRate = EXPORT_SAMPLE_RATE) {
  const re = new Float64Array(FFT_SIZE);
  const im = new Float64Array(FFT_SIZE);
  const start = Math.round(centerFrame - FFT_SIZE / 2);
  for (let i = 0; i < FFT_SIZE; i++) {
    const idx = start + i;
    const s = idx >= 0 && idx < left.length ? (left[idx] + right[idx]) * 0.5 : 0;
    const w = 0.5 * (1 - Math.cos(2 * Math.PI * i / (FFT_SIZE - 1)));
    re[i] = s * w;
  }
  fft(re, im);
  const mags = new Float64Array(FFT_SIZE / 2);
  for (let k = 0; k < FFT_SIZE / 2; k++) mags[k] = Math.hypot(re[k], im[k]);
  const bands = new Float32Array(64);
  const fMin = 30, fMax = 16000;
  for (let b = 0; b < 64; b++) {
    const f0 = fMin * Math.pow(fMax / fMin, b / 64);
    const f1 = fMin * Math.pow(fMax / fMin, (b + 1) / 64);
    const k0 = Math.max(1, Math.floor(f0 * FFT_SIZE / sampleRate));
    const k1 = Math.min(FFT_SIZE / 2 - 1, Math.max(k0, Math.floor(f1 * FFT_SIZE / sampleRate)));
    let peak = 0;
    for (let k = k0; k <= k1; k++) if (mags[k] > peak) peak = mags[k];
    // Hann-windowed sine of amplitude A peaks near A * N / 4.
    const amp = peak / (FFT_SIZE / 4);
    const db = 20 * Math.log10(amp + 1e-7);
    bands[b] = Math.max(0, Math.min(1, (db + 60) / 63));
  }
  return bands;
}

// Per-column min/max of the mono mix over [startFrame, +frameCount).
export function computeWaveform(left, right, startFrame, frameCount, columns = 256) {
  const min = new Float32Array(columns);
  const max = new Float32Array(columns);
  for (let c = 0; c < columns; c++) {
    const a = Math.floor(startFrame + frameCount * c / columns);
    const b = Math.max(a + 1, Math.floor(startFrame + frameCount * (c + 1) / columns));
    let lo = 0, hi = 0;
    for (let i = a; i < b && i < left.length; i++) {
      const s = (left[i] + right[i]) * 0.5;
      if (s < lo) lo = s;
      if (s > hi) hi = s;
    }
    min[c] = lo; max[c] = hi;
  }
  return { min, max };
}

// ---------- channel note timeline (CH grid / monitor) ----------
// Built from the compiler's per-channel note events, restricted
// to the channels that actually produce ops (built.channelOps),
// in playback order. A note sounds over [tick, tick+gate).
// v24: notes also carry their pitch (midi, float — glides keep
// the compiled note's pitch), and every channel gets the
// unified style's fixed colour family for its module kind
// (FM = cyan/magenta family, PCM = orange family, per the
// approved mock) plus a display label (FM 1.., PCM 1..).
const CH_COLORS = {
  fm: ['#22d3ee', '#f471b5', '#4ade80', '#a78bfa', '#38bdf8', '#fb7185', '#2dd4bf', '#e879f9'],
  pcm: ['#fbbf24', '#fb923c', '#facc15', '#f97316', '#fdba74', '#fde68a'],
  other: ['#94a3b8', '#a5b4fc', '#cbd5e1', '#7dd3fc'],
};
const MUTED_COLOR = '#64748b';
export function channelKindOf(chip) {
  if (chip === 'SPW' || chip === 'SPPCM') return 'pcm';
  if (chip === 'YM2151' || chip === 'YM2608') return 'fm';
  return 'other';
}
export function buildChannelTimeline(song, built) {
  const meta = new Map(song.channels.map(c => [`${c.module}:${c.ch}`, c]));
  const out = [];
  const kindCount = { fm: 0, pcm: 0, other: 0 };
  for (const co of built.channelOps || []) {
    const ch = meta.get(`${co.module}:${co.ch}`);
    if (!ch) continue;
    const chip = (song.modules && song.modules[co.module]) || ch.chip || '';
    const kind = channelKindOf(chip);
    const ki = kindCount[kind]++;
    const notes = [];
    for (const e of ch.events) {
      if (e.type !== 'note') continue;
      notes.push({
        start: e.tick,
        end: e.tick + Math.max(1, e.gate || e.dur || 0),
        vol: e.vol127 != null ? e.vol127 / 127 : (e.vol != null ? e.vol : 0.8),
        midi: e.midi != null ? e.midi : null,
      });
    }
    out.push({
      module: co.module, ch: co.ch, chip,
      pcm: kind === 'pcm',
      kind,
      color: CH_COLORS[kind][ki % CH_COLORS[kind].length],
      label: kind === 'fm' ? `FM ${ki + 1}` : kind === 'pcm' ? `PCM ${ki + 1}` : (chip || 'CH'),
      totalTicks: ch.totalTicks || 0,
      notes,
    });
  }
  return out;
}

// The tempo (BPM) in effect at a tick, from the song's tempo
// map ([tick, bpm] pairs, ascending). Null when the song has no
// tempo map. Used for the unified style's header readout.
export function tempoAtTick(song, tick) {
  const tm = song && song.tempoMap;
  if (!tm || !tm.length) return null;
  let bpm = tm[0][1];
  for (const [t, tp] of tm) {
    if (t <= tick) bpm = tp; else break;
  }
  return bpm;
}

// Whether a module is silent under the mixer's mute/solo state.
// moduleMuted may be a plain object keyed by module number, a
// Map, a Set of module numbers, or null (nothing muted).
export function isModuleMuted(moduleMuted, mod) {
  if (!moduleMuted) return false;
  if (moduleMuted instanceof Set) return moduleMuted.has(mod);
  if (moduleMuted instanceof Map) return !!moduleMuted.get(mod);
  return !!moduleMuted[mod];
}

// ---------- unified style: note occurrences on the export timeline ----------
// Expands the per-channel tick-space notes onto the EXPORT
// timeline (in seconds): the first pass, then the loop body
// repeated for every additional pass the budget renders. The
// mapping is the same global-loop model displayTickAt uses for
// the playhead (loop body = [earliest loop point, song end],
// span = budget.spanSec), so a note's occurrence starts exactly
// when the playhead model says that tick sounds in that pass —
// loop pass 2, 3, ... show their notes in step with the audio,
// whose length comes from the very same budget (loopBudget).
// Returns { channels: [{...timelineEntry, occ, maxDur}],
//           minMidi, maxMidi, totalSec, passes } with each
// channel's occ sorted by start second. maxDur is the channel's
// longest note (seconds) so the frame drawer can binary-search
// the visible window instead of scanning every note per frame.
export function buildRollNotes(timeline, song, budget) {
  const sec = (t) => tickToSec(song, t);
  const hasLoop = !!(budget && budget.hasLoop && budget.spanSec > 0);
  const passes = hasLoop
    ? Math.max(1, Math.round((budget.totalSec - budget.songSec) / budget.spanSec) + 1)
    : 1;
  const loopStart = hasLoop ? budget.loopStartTick : Infinity;
  let lo = Infinity, hi = -Infinity;
  const channels = timeline.map(ch => {
    const occ = [];
    let maxDur = 0;
    for (const n of ch.notes) {
      if (n.midi == null) continue;
      const s0 = sec(n.start), e0 = sec(n.end);
      const m = Math.round(n.midi);
      if (m < lo) lo = m;
      if (m > hi) hi = m;
      if (e0 - s0 > maxDur) maxDur = e0 - s0;
      occ.push({ start: s0, end: e0, midi: n.midi, vol: n.vol });
      if (hasLoop && n.start >= loopStart) {
        for (let k = 1; k < passes; k++)
          occ.push({ start: s0 + k * budget.spanSec, end: e0 + k * budget.spanSec, midi: n.midi, vol: n.vol });
      }
    }
    occ.sort((a, b) => a.start - b.start);
    return { ...ch, occ, maxDur };
  });
  // Pitch range: pad the used range out to whole octaves, keep
  // at least two octaves, at most the 88-key span.
  let minMidi = 36, maxMidi = 59;
  if (lo !== Infinity) {
    minMidi = Math.max(0, Math.floor((lo - 5) / 12) * 12);
    maxMidi = Math.min(127, Math.ceil((hi + 6) / 12) * 12 - 1);
    if (maxMidi - minMidi < 23) {
      const mid = (minMidi + maxMidi) / 2;
      minMidi = Math.max(0, Math.floor(mid / 12) * 12 - 12);
      maxMidi = Math.min(127, minMidi + 35);
      if (maxMidi - minMidi < 23) minMidi = Math.max(0, maxMidi - 35);
    }
    if (maxMidi - minMidi > 87) maxMidi = minMidi + 87;
  }
  let totalSec = budget ? (hasLoop ? budget.totalSec : budget.songSec) : 0;
  if (!totalSec) {
    for (const ch of channels) for (const n of ch.occ) if (n.end > totalSec) totalSec = n.end;
  }
  return { channels, minMidi, maxMidi, totalSec, passes };
}

// Rows for the unified style's CH monitor: one row per channel
// while the count stays readable (<= 20), otherwise one row per
// module at the loudest member's level. `states` is the
// channelStatesAt result parallel to roll.channels.
export const UNIFIED_MONITOR_MAX_CHANNEL_ROWS = 20;
export function unifiedMonitorRows(roll, states, moduleMuted) {
  const chans = (roll && roll.channels) || [];
  const lvl = (i) => {
    const s = states && states[i];
    return s && s.on ? 0.45 + 0.55 * Math.max(0, Math.min(1, s.level || 0)) : 0;
  };
  if (chans.length <= UNIFIED_MONITOR_MAX_CHANNEL_ROWS) {
    return chans.map((ch, i) => ({
      label: ch.label, level: lvl(i), color: ch.color,
      muted: isModuleMuted(moduleMuted, ch.module),
    }));
  }
  const byMod = new Map();
  chans.forEach((ch, i) => {
    if (!byMod.has(ch.module)) {
      byMod.set(ch.module, {
        label: `M${ch.module} ${ch.chip}`, level: 0, color: ch.color,
        muted: isModuleMuted(moduleMuted, ch.module),
      });
    }
    const r = byMod.get(ch.module);
    if (lvl(i) > r.level) r.level = lvl(i);
  });
  return [...byMod.values()];
}

// Header sub-line for the unified style ("MMLDRV ・ FM + PCM"),
// from the kinds of modules the song actually uses.
export function videoModuleText(built) {
  const chips = new Set(((built && built.modules) || []).map(m => m.chip));
  const parts = [];
  if (chips.has('YM2151') || chips.has('YM2608')) parts.push('FM');
  if (chips.has('SPW') || chips.has('SPPCM')) parts.push('PCM');
  return 'MMLDRV' + (parts.length ? ' ・ ' + parts.join(' + ') : '');
}

// Bottom-right meta line of the unified style's progress row.
export function videoMetaText(width, fps) {
  return `${width >= 1920 ? 'FullHD' : 'HD'} ・ ${fps}fps ・ H.264 + AAC`;
}

// State of every channel at a tick: on (a note's gate covers the
// tick), hot (a note started within hotTicks before the tick),
// level = the sounding note's volume (0 when off).
export function channelStatesAt(timeline, tick, hotTicks = 96) {
  return timeline.map(ch => {
    let on = false, hot = false, level = 0;
    for (const n of ch.notes) {
      if (n.start > tick) break;
      if (tick < n.end) { on = true; if (n.vol > level) level = n.vol; }
      if (tick - n.start < hotTicks) hot = true;
    }
    return { on, hot, level, pcm: ch.pcm };
  });
}

// ---------- unified style frame drawing (v24) ----------
// The approved all-in design, drawn in the mock's 960x540
// reference coordinates and scaled to the frame (both export
// resolutions and the panel preview are 16:9). No shadowBlur
// anywhere — glow is faked with layered alpha fills so a
// FullHD/60fps encode stays fast. view.unified carries:
//   { roll (buildRollNotes result), tSec (export-timeline
//     seconds), states (channelStatesAt at the display tick),
//     moduleMuted, bands (64), scope ({min,max} columns),
//     bpm (number|null), moduleText, metaText }
const ROLL_WIN_SEC = 4; // seconds of notes visible above the keys
function rrPath(g, x, y, w, h, r) {
  const rad = Math.max(0, Math.min(r, w / 2, h / 2));
  g.beginPath();
  g.moveTo(x + rad, y);
  g.arcTo(x + w, y, x + w, y + h, rad);
  g.arcTo(x + w, y + h, x, y + h, rad);
  g.arcTo(x, y + h, x, y, rad);
  g.arcTo(x, y, x + w, y, rad);
  g.closePath();
}
function panelPath(g, X, Y, x, y, w, h, fill, stroke) {
  g.fillStyle = fill;
  rrPath(g, X(x), Y(y), X(w), Y(h), X(8));
  g.fill();
  if (stroke) {
    g.strokeStyle = stroke;
    g.lineWidth = 1;
    rrPath(g, X(x), Y(y), X(w), Y(h), X(8));
    g.stroke();
  }
}
function drawUnifiedRoll(g, X, Y, sy, u) {
  const x = X(24), y = Y(64), w = X(636), h = Y(336), kbH = Y(30);
  const hitY = y + h - kbH;
  panelPath(g, X, Y, 24, 64, 636, 336, 'rgba(13,18,30,0.9)', 'rgba(94,120,160,0.35)');
  const roll = u.roll;
  const lo = roll.minMidi, hi = roll.maxMidi;
  const span = Math.max(1, hi - lo);
  const midiX = (m) => x + ((m - lo) / span) * w;
  const semiW = w / span;
  // octave guide lines (every C in range)
  g.strokeStyle = 'rgba(120,150,190,0.10)';
  g.lineWidth = 1;
  for (let m = Math.ceil(lo / 12) * 12; m <= hi; m += 12) {
    const gx = midiX(m);
    g.beginPath(); g.moveTo(gx, y + Y(6)); g.lineTo(gx, hitY); g.stroke();
  }
  // falling notes (visible window only, via per-channel maxDur)
  const t = u.tSec, win = ROLL_WIN_SEC;
  const litWhite = [], litBlack = [];
  const BLACK = new Set([1, 3, 6, 8, 10]);
  g.save();
  g.beginPath(); g.rect(x, y, w, h - kbH); g.clip();
  for (const ch of roll.channels) {
    const muted = isModuleMuted(u.moduleMuted, ch.module);
    const col = muted ? MUTED_COLOR : ch.color;
    let a = 0, b = ch.occ.length;
    const from = t - ch.maxDur - 0.001;
    while (a < b) {
      const mid = (a + b) >> 1;
      if (ch.occ[mid].start < from) a = mid + 1; else b = mid;
    }
    for (let i = a; i < ch.occ.length; i++) {
      const n = ch.occ[i];
      if (n.start > t + win) break;
      if (n.end <= t) continue;
      const untilStart = n.start - t;
      const dur = n.end - n.start;
      const topY = hitY - ((untilStart + dur) / win) * (hitY - y);
      const botY = hitY - (untilStart / win) * (hitY - y);
      const nw = Math.max(X(7), semiW - X(2));
      const nx = midiX(n.midi) - nw / 2;
      const nh = Math.max(Y(4), botY - topY);
      const sounding = untilStart <= 0;
      g.fillStyle = col;
      if (muted) {
        g.globalAlpha = 0.4;
        rrPath(g, nx, topY, nw, nh, X(3)); g.fill();
      } else if (sounding) {
        g.globalAlpha = 0.35;
        rrPath(g, nx - X(3), topY - Y(3), nw + X(6), nh + Y(6), X(5)); g.fill();
        g.globalAlpha = 1;
        rrPath(g, nx, topY, nw, nh, X(3)); g.fill();
        const pc = ((Math.round(n.midi) % 12) + 12) % 12;
        (BLACK.has(pc) ? litBlack : litWhite).push({ midi: n.midi, color: col });
      } else {
        g.globalAlpha = 0.82;
        rrPath(g, nx, topY, nw, nh, X(3)); g.fill();
      }
      g.globalAlpha = 1;
    }
  }
  g.restore();
  // hit line
  g.fillStyle = 'rgba(160,220,255,0.5)';
  g.fillRect(x, hitY - 1, w, Math.max(1, Y(2)));
  // keyboard: white base, lit whites, black keys, lit blacks
  const kbY = hitY + 1, kbH2 = kbH - 1;
  g.fillStyle = '#dfe6ee';
  g.fillRect(x, kbY, w, kbH2);
  for (const k of litWhite)
    { g.globalAlpha = 0.85; g.fillStyle = k.color; g.fillRect(midiX(k.midi) - semiW / 2, kbY, semiW, kbH2); }
  g.globalAlpha = 1;
  for (let m = lo; m <= hi; m++) {
    if (!BLACK.has(((m % 12) + 12) % 12)) continue;
    g.fillStyle = 'rgba(10,14,22,0.88)';
    const bw = semiW * 0.62;
    g.fillRect(midiX(m) - bw / 2, kbY, bw, kbH2 * 0.58);
  }
  for (const k of litBlack) {
    const bw = semiW * 0.62;
    g.globalAlpha = 0.9; g.fillStyle = k.color;
    g.fillRect(midiX(k.midi) - bw / 2, kbY, bw, kbH2 * 0.58);
  }
  g.globalAlpha = 1;
  g.fillStyle = '#5b6b82';
  g.font = `600 ${Math.max(1, Math.round(10 * sy))}px ui-monospace, monospace`;
  g.fillText('PIANO ROLL', x + X(8), y + Y(16));
}
function drawUnifiedScope(g, X, Y, sy, u) {
  const x = X(676), y = Y(64), w = X(260), h = Y(150);
  panelPath(g, X, Y, 676, 64, 260, 150, 'rgba(8,16,12,0.95)', 'rgba(74,222,128,0.4)');
  g.strokeStyle = 'rgba(74,222,128,0.14)';
  g.lineWidth = 1;
  for (let i = 1; i < 6; i++) {
    const gx = x + w * i / 6;
    g.beginPath(); g.moveTo(gx, y + Y(22)); g.lineTo(gx, y + h - Y(8)); g.stroke();
  }
  for (let i = 1; i < 4; i++) {
    const gy = y + Y(22) + (h - Y(30)) * i / 4;
    g.beginPath(); g.moveTo(x + X(8), gy); g.lineTo(x + w - X(8), gy); g.stroke();
  }
  g.fillStyle = '#4ade80';
  g.font = `600 ${Math.max(1, Math.round(10 * sy))}px ui-monospace, monospace`;
  g.fillText('OSCILLOSCOPE', x + X(10), y + Y(15));
  g.textAlign = 'right';
  g.fillText('CH-A 2.0V/div', x + w - X(10), y + Y(15));
  g.textAlign = 'left';
  const sc = u.scope;
  const midY = y + Y(22) + (h - Y(30)) / 2, amp = (h - Y(40)) / 2;
  const x0 = x + X(8), x1 = x + w - X(8);
  const plot = (width, alpha) => {
    g.beginPath();
    const C = sc ? sc.min.length : 0;
    if (!C) { g.moveTo(x0, midY); g.lineTo(x1, midY); }
    for (let i = 0; i < C; i++) {
      const cx = x0 + (x1 - x0) * (C === 1 ? 0 : i / (C - 1));
      const v = Math.max(-1, Math.min(1, (sc.min[i] + sc.max[i]) / 2));
      const py = midY - v * amp;
      if (i === 0) g.moveTo(cx, py); else g.lineTo(cx, py);
    }
    g.strokeStyle = `rgba(74,222,128,${alpha})`;
    g.lineWidth = width;
    g.stroke();
  };
  plot(Math.max(2, Y(5)), 0.22);
  plot(Math.max(1, Y(2)), 1);
}
function drawUnifiedMonitor(g, X, Y, sy, u) {
  const x = X(676), y = Y(228), w = X(260), h = Y(172);
  panelPath(g, X, Y, 676, 228, 260, 172, 'rgba(13,18,30,0.9)', 'rgba(94,120,160,0.35)');
  g.fillStyle = '#5b6b82';
  g.font = `600 ${Math.max(1, Math.round(10 * sy))}px ui-monospace, monospace`;
  g.fillText('CH MONITOR', x + X(10), y + Y(16));
  const rows = unifiedMonitorRows(u.roll, u.states, u.moduleMuted);
  if (!rows.length) return;
  const rowH = (h - Y(28)) / rows.length;
  const fontRef = Math.min(11, Math.max(6, (172 - 28) / rows.length * 0.72));
  rows.forEach((r, i) => {
    const ry = y + Y(24) + i * rowH;
    g.fillStyle = r.muted ? '#556072' : (r.level > 0.03 ? '#e8f6ff' : '#67748c');
    g.font = `500 ${Math.max(1, Math.round(fontRef * sy))}px ui-monospace, monospace`;
    g.fillText(r.label, x + X(10), ry + Y(fontRef + 1));
    const bx = x + X(62), bw = w - X(74), segs = 14;
    for (let sg = 0; sg < segs; sg++) {
      const on = r.level * segs > sg;
      g.fillStyle = !on ? 'rgba(120,140,170,0.15)'
        : r.muted ? '#475569'
        : (sg > 11 ? '#f87171' : sg > 8 ? '#fbbf24' : '#34e0a1');
      g.fillRect(bx + sg * (bw / segs) + 1, ry + Y(2), bw / segs - 2, Math.max(1, rowH - Y(6)));
    }
  });
}
function drawUnifiedSpectrum(g, X, Y, sy, u) {
  const x = X(24), w = X(912), base = Y(500);
  g.fillStyle = '#5b6b82';
  g.font = `600 ${Math.max(1, Math.round(10 * sy))}px ui-monospace, monospace`;
  g.fillText('SPECTRUM', x + X(2), Y(418));
  const bands = u.bands || new Float32Array(64);
  const grad = g.createLinearGradient(0, base - Y(74), 0, base);
  grad.addColorStop(0, '#f471b5');
  grad.addColorStop(0.55, '#818cf8');
  grad.addColorStop(1, '#22d3ee');
  g.fillStyle = grad;
  const n = bands.length, bw = w / n;
  for (let b = 0; b < n; b++) {
    const bh = Y(6) + Math.max(0, Math.min(1, bands[b])) * Y(68);
    g.globalAlpha = 0.28;
    g.fillRect(x + b * bw + 1, base - bh - Y(3), bw - 2, bh + Y(6));
    g.globalAlpha = 1;
    g.fillRect(x + b * bw + 1, base - bh, bw - 2, bh);
    g.globalAlpha = 0.13;
    g.fillRect(x + b * bw + 1, base + Y(3), bw - 2, bh * 0.32);
    g.globalAlpha = 1;
  }
  g.fillStyle = 'rgba(160,220,255,0.4)';
  g.fillRect(x, base, w, 1);
}
function drawUnifiedProgress(g, X, Y, sy, view, u) {
  const x = X(24), y = Y(522), w = X(912), h = Math.max(2, Y(6));
  g.fillStyle = 'rgba(120,140,170,0.25)';
  rrPath(g, x, y, w, h, h / 2); g.fill();
  g.font = `600 ${Math.max(1, Math.round(10 * sy))}px ui-monospace, monospace`;
  if (view.loopFrom != null) {
    const lx = x + w * Math.max(0, Math.min(1, view.loopFrom));
    g.fillStyle = 'rgba(52,224,161,0.35)';
    g.fillRect(lx, y, x + w - lx, h);
    g.fillStyle = '#34e0a1';
    g.fillText('LOOP', lx + X(4), y - Y(5));
  }
  g.fillStyle = '#22d3ee';
  const pw = Math.min(w, Math.max(X(6), w * Math.max(0, Math.min(1, view.progress || 0))));
  rrPath(g, x, y, pw, h, h / 2); g.fill();
  if (u.metaText) {
    g.fillStyle = '#8fa3bf';
    g.font = `500 ${Math.max(1, Math.round(10 * sy))}px ui-monospace, monospace`;
    g.textAlign = 'right';
    g.fillText(u.metaText, X(936), y - Y(5));
    g.textAlign = 'left';
  }
}
export function drawUnifiedFrame(g, W, H, view) {
  const u = view.unified;
  const sx = W / 960, sy = H / 540;
  const X = (v) => v * sx, Y = (v) => v * sy;
  const bg = g.createLinearGradient(0, 0, 0, H);
  bg.addColorStop(0, '#070a12');
  bg.addColorStop(0.6, '#05070c');
  bg.addColorStop(1, '#04060a');
  g.fillStyle = bg;
  g.fillRect(0, 0, W, H);
  g.fillStyle = 'rgba(255,255,255,0.012)';
  for (let x = 0; x < W; x += Math.max(1, X(4))) g.fillRect(x, 0, 1, H);
  // header: title + module line (left), BPM + time (right)
  g.textAlign = 'left';
  g.textBaseline = 'alphabetic';
  g.fillStyle = '#e8f6ff';
  g.font = `700 ${Math.round(21 * sy)}px system-ui, sans-serif`;
  g.fillText(view.title || '', X(24), Y(40));
  g.fillStyle = '#7dd3fc';
  g.font = `500 ${Math.max(1, Math.round(12 * sy))}px ui-monospace, monospace`;
  g.fillText(u.moduleText || '', X(25), Y(58));
  g.textAlign = 'right';
  if (u.bpm != null) {
    g.fillStyle = '#8fa3bf';
    g.font = `500 ${Math.max(1, Math.round(12 * sy))}px ui-monospace, monospace`;
    g.fillText(`BPM ${Math.round(u.bpm)}`, W - X(24), Y(34));
  }
  g.fillStyle = '#e8f6ff';
  g.font = `600 ${Math.max(1, Math.round(15 * sy))}px ui-monospace, monospace`;
  g.fillText(view.timeText || '', W - X(24), Y(56));
  g.textAlign = 'left';
  drawUnifiedRoll(g, X, Y, sy, u);
  drawUnifiedScope(g, X, Y, sy, u);
  drawUnifiedMonitor(g, X, Y, sy, u);
  drawUnifiedSpectrum(g, X, Y, sy, u);
  drawUnifiedProgress(g, X, Y, sy, view, u);
}

// ---------- eyecatch (v37): the opening title card ----------
// Pure planning + drawing, Node-testable like the rest of this
// module. The exporter prepends eyecatchPlan(fps).frames video
// frames and the matching count of silent audio frames, so the
// song itself (frames, PCM, loop budget, fade) is bit-for-bit
// the export it always was, just shifted later in the file.
export const EYECATCH_SECONDS = 2.5;
export const EYECATCH_FADE_IN_SECONDS = 0.7;
export const EYECATCH_CROSSFADE_SECONDS = 0.5;

export function eyecatchFrameCount(fps) {
  return Math.max(1, Math.round(EYECATCH_SECONDS * fps));
}

// The eyecatch's extent in the three units the exporter juggles:
// video frames (at the chosen fps), seconds (frames / fps — the
// canonical length, so video and audio agree exactly), and
// silent PCM frames at the export sample rate.
export function eyecatchPlan(fps, sampleRate = EXPORT_SAMPLE_RATE) {
  const frames = eyecatchFrameCount(fps);
  const seconds = frames / fps;
  return { frames, seconds, silenceFrames: Math.round(seconds * sampleRate) };
}

// Animation phases at eyecatch-local time t (seconds): the
// title fades / slides in over the first EYECATCH_FADE_IN_SECONDS
// (ease-out cubic), holds, then crossfades into the main visuals
// over the last EYECATCH_CROSSFADE_SECONDS. inP drives the
// card's own elements; outP is how far the card has dissolved
// (the exporter draws the song's first frame underneath while
// outP > 0, and the card is drawn at master alpha 1 - outP).
export function eyecatchPhaseAt(t, dur = EYECATCH_SECONDS) {
  const clamp01 = (v) => Math.max(0, Math.min(1, v));
  const x = clamp01(t / EYECATCH_FADE_IN_SECONDS);
  return {
    inP: 1 - Math.pow(1 - x, 3),
    outP: clamp01((t - (dur - EYECATCH_CROSSFADE_SECONDS)) / EYECATCH_CROSSFADE_SECONDS),
  };
}

// Title resolution, in order: the compiled song's |"..." title,
// the loaded file's name without directory / extension, the
// caller-supplied fallback (the export options' title), and
// finally a fixed placeholder so the card never renders blank.
export function resolveEyecatchTitle(song, fileName, fallbackTitle) {
  const t = song && typeof song.title === 'string' ? song.title.trim() : '';
  if (t) return t;
  if (fileName) {
    const base = String(fileName).split(/[\\/]/).pop().replace(/\.[^.]*$/, '').trim();
    if (base) return base;
  }
  const f = typeof fallbackTitle === 'string' ? fallbackTitle.trim() : '';
  if (f) return f;
  return 'UNTITLED';
}

// The chip line under the title: the song's module chip names
// in module order, duplicates removed ("YM2151 + YM2608 + SPW").
export function eyecatchChipText(built) {
  const seen = [];
  for (const m of (built && built.modules) || [])
    if (m && m.chip && !seen.includes(m.chip)) seen.push(m.chip);
  return seen.join(' + ');
}

// Deterministic pseudo-random in [0,1) for the decorative bars
// (same bar pattern on every frame and every machine).
function eyecatchBarRand(i) {
  const x = Math.sin(i * 127.1 + 311.7) * 43758.5453;
  return x - Math.floor(x);
}

// Draw one eyecatch frame. view.eyecatch = { title, chips, t,
// dur } with t / dur in eyecatch-local seconds. Drawn in the
// unified style's 960x540 reference coordinates. Like the
// unified style there is no shadowBlur: the title's neon glow
// is layered alpha passes at small offsets. When the phase's
// outP > 0 the caller draws the main frame first and this card
// is laid over it at master alpha (1 - outP) — a crossfade.
export function drawEyecatchFrame(g, W, H, view) {
  const ec = (view && view.eyecatch) || {};
  const title = ec.title || '';
  const chips = ec.chips || '';
  const dur = ec.dur || EYECATCH_SECONDS;
  const { inP, outP } = eyecatchPhaseAt(ec.t || 0, dur);
  const A = 1 - outP;
  const sx = W / 960, sy = H / 540;
  const X = (v) => v * sx, Y = (v) => v * sy;
  g.save();
  g.textBaseline = 'alphabetic';
  // background: deep navy field with a soft indigo glow
  // behind the centre (the approved mock's look)
  const bg = g.createLinearGradient(0, 0, 0, H);
  bg.addColorStop(0, '#0d1531');
  bg.addColorStop(0.55, '#070b1d');
  bg.addColorStop(1, '#04060f');
  g.globalAlpha = A;
  g.fillStyle = bg;
  g.fillRect(0, 0, W, H);
  if (typeof g.createRadialGradient === 'function') {
    const rg = g.createRadialGradient(W / 2, H * 0.44, 10, W / 2, H * 0.44, W * 0.55);
    rg.addColorStop(0, 'rgba(88,80,220,0.20)');
    rg.addColorStop(1, 'rgba(88,80,220,0)');
    g.fillStyle = rg;
    g.fillRect(0, 0, W, H);
  }
  // neon frame: a wide faint pass under a thin bright pass
  const fx = X(26), fy = Y(26), fw = W - X(52), fh = H - Y(52);
  const frameGrad = g.createLinearGradient(fx, 0, fx + fw, 0);
  frameGrad.addColorStop(0, '#40e0ff');
  frameGrad.addColorStop(0.5, '#818cf8');
  frameGrad.addColorStop(1, '#ff5fd2');
  g.strokeStyle = frameGrad;
  g.globalAlpha = 0.22 * A;
  g.lineWidth = Math.max(2, Y(5));
  rrPath(g, fx, fy, fw, fh, X(10)); g.stroke();
  g.globalAlpha = 0.9 * A;
  g.lineWidth = Math.max(1, Y(1.6));
  rrPath(g, fx, fy, fw, fh, X(10)); g.stroke();
  // spectrum-style bars along the bottom: fixed pattern,
  // gently breathing, rising with the fade-in
  const bars = 48, bx0 = X(70), bx1 = W - X(70), base = Y(492);
  const barGrads = [
    ['#40e0ff', '#0066ff'], ['#ff5fd2', '#8a2be2'], ['#ffe95f', '#ff7b00'],
  ].map(([c0, c1]) => {
    const gr = g.createLinearGradient(0, base - Y(120), 0, base);
    gr.addColorStop(0, c0); gr.addColorStop(1, c1);
    return gr;
  });
  const bw = (bx1 - bx0) / bars;
  for (let i = 0; i < bars; i++) {
    const r = eyecatchBarRand(i);
    const breathe = 0.84 + 0.16 * Math.sin((ec.t || 0) * 2.2 + i * 0.55);
    const bh = Y(8) + r * Y(104) * breathe * inP;
    g.globalAlpha = 0.75 * A;
    g.fillStyle = barGrads[Math.floor(r * 3) % 3];
    g.fillRect(bx0 + i * bw + 1, base - bh, Math.max(1, bw - 2), bh);
  }
  g.textAlign = 'center';
  // brand line (top centre, letter-spaced, cyan)
  const brandP = Math.max(0, Math.min(1, ((ec.t || 0) - 0.15) / 0.6));
  g.globalAlpha = brandP * A;
  g.fillStyle = '#40e0ff';
  g.font = `600 ${Math.max(1, Math.round(15 * sy))}px system-ui, sans-serif`;
  g.fillText('WEB版 MMLDRV PLAYER'.split('').join('\u2009'), W / 2, Y(118));
  // title: glow passes (magenta vertical, cyan vertical) then
  // the white core; slides up 18 ref-px while fading in
  let tSize = 58;
  g.font = `800 ${Math.round(tSize * sy)}px system-ui, sans-serif`;
  while (tSize > 20 && g.measureText(title).width > W * 0.84) {
    tSize -= 4;
    g.font = `800 ${Math.round(tSize * sy)}px system-ui, sans-serif`;
  }
  const tY = Y(272) + (1 - inP) * Y(18);
  g.globalAlpha = 0.38 * inP * A;
  g.fillStyle = '#ff5fd2';
  g.fillText(title, W / 2, tY + Y(2.4));
  g.fillText(title, W / 2, tY - Y(2.4));
  g.fillStyle = '#40e0ff';
  g.fillText(title, W / 2 + X(2.4), tY);
  g.fillText(title, W / 2 - X(2.4), tY);
  g.globalAlpha = inP * A;
  g.fillStyle = '#ffffff';
  g.fillText(title, W / 2, tY);
  // divider
  const dGrad = g.createLinearGradient(W / 2 - X(170), 0, W / 2 + X(170), 0);
  dGrad.addColorStop(0, 'rgba(255,95,210,0)');
  dGrad.addColorStop(0.5, '#ff5fd2');
  dGrad.addColorStop(0.75, '#40e0ff');
  dGrad.addColorStop(1, 'rgba(64,224,255,0)');
  g.globalAlpha = inP * A;
  g.fillStyle = dGrad;
  g.fillRect(W / 2 - X(170), Y(302), X(340), Math.max(1, Y(2)));
  // chip line
  if (chips) {
    g.fillStyle = '#aebadd';
    g.font = `500 ${Math.max(1, Math.round(17 * sy))}px system-ui, sans-serif`;
    g.fillText(chips.split('').join('\u2009'), W / 2, Y(340));
  }
  g.restore();
  g.textAlign = 'left';
}

// ---------- frame drawing (Canvas2D-like context) ----------
// view: { style, title, fileName, timeText, loopText, progress,
//         loopFrom (0..1|null), bands, wave, channels }
// The 'unified' style (v24) needs view.unified (see above) and
// dispatches to drawUnifiedFrame; without it, it falls back to
// the spectrum layout below.
export function drawVideoFrame(g, W, H, view) {
  if (view.style === 'unified' && view.unified) {
    drawUnifiedFrame(g, W, H, view);
    return;
  }
  const pad = W * 0.045;
  const bg = g.createLinearGradient(0, 0, 0, H);
  bg.addColorStop(0, '#070a0f');
  bg.addColorStop(1, '#0b0f16');
  g.fillStyle = bg;
  g.fillRect(0, 0, W, H);
  // header
  g.fillStyle = '#e9eff6';
  g.font = `700 ${Math.round(H * 0.052)}px system-ui, sans-serif`;
  g.textBaseline = 'alphabetic';
  g.fillText(view.title || '', pad, pad * 0.55 + H * 0.052);
  g.fillStyle = '#2fe6cf';
  g.font = `${Math.round(H * 0.024)}px ui-monospace, monospace`;
  g.fillText(view.fileName || '', pad, pad * 0.55 + H * 0.052 + H * 0.042);
  g.fillStyle = '#8d9cae';
  g.font = `${Math.round(H * 0.026)}px ui-monospace, monospace`;
  const timeW = g.measureText(view.timeText || '').width;
  g.fillText(view.timeText || '', W - pad - timeW, pad * 0.55 + H * 0.052);
  // visual area
  const vx = pad, vy = H * 0.20, vw = W - pad * 2, vh = H * 0.60;
  g.fillStyle = '#05070a';
  g.fillRect(vx, vy, vw, vh);
  if (view.style === 'wave' && view.wave) {
    const { min, max } = view.wave;
    const midY = vy + vh / 2;
    g.strokeStyle = 'rgba(255,255,255,0.08)';
    g.beginPath(); g.moveTo(vx, midY); g.lineTo(vx + vw, midY); g.stroke();
    g.fillStyle = 'rgba(47,230,207,0.85)';
    const n = min.length;
    for (let c = 0; c < n; c++) {
      const x = vx + vw * c / n;
      const wdt = Math.max(1, vw / n - 1);
      const y0 = midY - max[c] * vh * 0.48;
      const y1 = midY - min[c] * vh * 0.48;
      g.fillRect(x, y0, wdt, Math.max(1, y1 - y0));
    }
  } else if (view.style === 'grid' && view.channels) {
    const cells = view.channels;
    const cols = Math.max(1, Math.min(13, cells.length));
    const rows = Math.ceil(cells.length / cols);
    const gap = Math.max(3, W * 0.004);
    const cw = (vw - gap * (cols - 1)) / cols;
    const chh = Math.min((vh - gap * (rows - 1)) / rows, cw / 1.35);
    const yOff = vy + (vh - (chh * rows + gap * (rows - 1))) / 2;
    cells.forEach((s, i) => {
      const cx = vx + (i % cols) * (cw + gap);
      const cy = yOff + Math.floor(i / cols) * (chh + gap);
      let fill = '#1a222f';
      if (s.on) fill = s.hot ? '#ffb454' : (s.pcm ? '#6ea8ff' : '#2fe6cf');
      g.fillStyle = fill;
      g.globalAlpha = s.on ? 0.35 + 0.65 * Math.max(0.25, s.level || 0) : 1;
      g.fillRect(cx, cy, cw, chh);
      g.globalAlpha = 1;
    });
  } else {
    // spectrum (default): 64 bars with the mock's gradient,
    // quarter grid lines behind.
    const bands = view.bands || new Float32Array(64);
    g.strokeStyle = 'rgba(255,255,255,0.05)';
    for (let q = 1; q < 4; q++) {
      const y = vy + vh * q / 4;
      g.beginPath(); g.moveTo(vx, y); g.lineTo(vx + vw, y); g.stroke();
    }
    const grad = g.createLinearGradient(0, vy + vh, 0, vy);
    grad.addColorStop(0, '#0e7d72');
    grad.addColorStop(0.65, '#2fe6cf');
    grad.addColorStop(1, '#ffb454');
    g.fillStyle = grad;
    const n = bands.length;
    const bw = vw / n;
    for (let b = 0; b < n; b++) {
      const h = Math.max(2, bands[b] * vh * 0.96);
      g.fillRect(vx + b * bw + bw * 0.18, vy + vh - h, bw * 0.64, h);
    }
  }
  // progress: track + loop region + played fill
  const py = H * 0.875, ph = Math.max(3, H * 0.011);
  g.fillStyle = '#232c3b';
  g.fillRect(pad, py, W - pad * 2, ph);
  if (view.loopFrom != null) {
    g.fillStyle = 'rgba(255,180,84,0.28)';
    const lx = pad + (W - pad * 2) * view.loopFrom;
    g.fillRect(lx, py, pad + (W - pad * 2) - lx, ph);
  }
  const pgrad = g.createLinearGradient(pad, 0, W - pad, 0);
  pgrad.addColorStop(0, '#17b3a0');
  pgrad.addColorStop(1, '#2fe6cf');
  g.fillStyle = pgrad;
  g.fillRect(pad, py, (W - pad * 2) * Math.max(0, Math.min(1, view.progress || 0)), ph);
  // footer texts
  g.fillStyle = '#8d9cae';
  g.font = `${Math.round(H * 0.024)}px ui-monospace, monospace`;
  g.fillText(view.timeText || '', pad, py + ph + H * 0.045);
  if (view.loopText) {
    g.fillStyle = '#ffb454';
    const lw = g.measureText(view.loopText).width;
    g.fillText(view.loopText, W - pad - lw, py + ph + H * 0.045);
  }
}

// ---------- audio render for video (identical to WAV) ----------
// Renders the soundtrack PCM through the same path and budget as
// the WAV export. Returns { left, right, frames, seconds, budget }.
export async function renderVideoAudioPcm({
  init, song, built, loopCount = 2, fadeOn = true,
  onProgress = null, yieldControl = null,
}) {
  const budget = loopBudget(song, built, tickToSec, { loops: loopCount, fade: fadeOn });
  const ProcessorClass = await loadEngineClass(EXPORT_SAMPLE_RATE);
  const { left, right, songFrames, targetFrames } = await renderSongToPcm({
    ProcessorClass, init,
    sampleRate: EXPORT_SAMPLE_RATE,
    maxSeconds: budget.hasLoop ? budget.maxSeconds : null,
    onProgress, yieldControl,
  });
  let frames;
  if (budget.hasLoop) {
    frames = targetFrames;
    if (budget.fadeSeconds > 0)
      applyFadeOut(left, right, frames, Math.round(budget.fadeSeconds * EXPORT_SAMPLE_RATE));
  } else {
    frames = audibleFrames(left, right, songFrames, EXPORT_SAMPLE_RATE);
  }
  return { left, right, frames, seconds: frames / EXPORT_SAMPLE_RATE, budget };
}

// ---------- the encode pass (browser / WebCodecs only) ----------
export async function exportSongToMp4({
  init, song, built, options, onProgress = null, shouldCancel = null, yieldControl = null,
}) {
  if (!webCodecsAvailable())
    throw new Error('このブラウザでは WebCodecs（VideoEncoder / AudioEncoder）が使えないため、動画書き出しはできません');
  const yieldNow = yieldControl || (() => new Promise(r => setTimeout(r, 0)));
  const { width, height, fps, style, loopCount, fadeOn, title, fileName } = options;
  const videoBitrate = options.videoBitrate || videoBitrateFor(width, height, fps);
  const audioBitrate = options.audioBitrate || VIDEO_AUDIO_BITRATE;
  const sr = EXPORT_SAMPLE_RATE;

  const pcm = await renderVideoAudioPcm({
    init, song, built, loopCount, fadeOn,
    onProgress: onProgress ? (r) => onProgress(r * 0.3) : null,
    yieldControl,
  });
  if (shouldCancel && shouldCancel()) return { cancelled: true };
  const timeline = buildChannelTimeline(song, built);
  // Unified style (v24): expand the notes onto the export
  // timeline ONCE (same budget as the audio, so loop passes
  // line up), plus the header/meta texts. Other styles skip it.
  const roll = style === 'unified' ? buildRollNotes(timeline, song, pcm.budget) : null;
  const moduleText = videoModuleText(built);
  const metaText = videoMetaText(width, fps);
  // Eyecatch (v37): eye.frames silent title-card frames lead
  // the file; the song's own frames follow unchanged. All
  // totals (frame count, seconds, progress, loop marker) are
  // on the FULL timeline; the song-relative position stays
  // what drives the visuals and the playhead model.
  const eye = eyecatchPlan(fps, sr);
  const eyeTitle = resolveEyecatchTitle(song, fileName, title);
  const eyeChips = eyecatchChipText(built);
  const songFrames = Math.max(1, Math.ceil(pcm.seconds * fps));
  const totalFrames = eye.frames + songFrames;
  const totalSeconds = eye.seconds + pcm.seconds;
  const frameDurUs = (i) => Math.round((i + 1) * 1e6 / fps) - Math.round(i * 1e6 / fps);
  const loopFrom = pcm.budget.hasLoop
    ? (eye.seconds + tickToSec(song, pcm.budget.loopStartTick)) / totalSeconds : null;

  const mux = new Mp4Muxer();
  const vt = mux.addVideoTrack({
    width, height,
    // Colour description for the avc1 entry's colr box (v23):
    // at these sizes the browser encodes the canvas frames as
    // BT.709 limited range — evidenced by the SPS VUI of a
    // real exported file (ffprobe on the user's v22 exelica
    // export: primaries bt709, transfer iec61966-2-1, matrix
    // bt709, range tv), and by the identical colr values in
    // ffmpeg's remux of that file (nclx 1/13/1, full-range 0).
    color: { primaries: 1, transfer: 13, matrix: 1, fullRange: false },
  });
  const at = mux.addAudioTrack({
    sampleRate: sr, channels: 2, maxBitrate: audioBitrate, avgBitrate: audioBitrate,
  });

  // Preflight BOTH encoder configurations (v22): an unsupported
  // configuration must fail the export here with a clear message,
  // never degrade into a video-only file. The config object the
  // browser returns as supported is the one we configure with.
  const videoCfg = {
    codec: avcCodecString(width, height, fps),
    width, height, bitrate: videoBitrate, framerate: fps,
    avc: { format: 'avc' }, latencyMode: 'quality',
  };
  const audioCfg = audioEncoderConfig(sr, 2, audioBitrate);
  if (typeof VideoEncoder.isConfigSupported === 'function') {
    const s = await VideoEncoder.isConfigSupported(videoCfg);
    if (!s.supported)
      throw new Error(`動画書き出し: このブラウザは H.264 映像エンコード（${videoCfg.codec} / ${width}x${height}）に対応していません`);
    if (s.config) { videoCfg.codec = s.config.codec || videoCfg.codec; }
  }
  if (typeof AudioEncoder.isConfigSupported === 'function') {
    const s = await AudioEncoder.isConfigSupported(audioCfg);
    if (!s.supported)
      throw new Error('動画書き出し: このブラウザは AAC 音声エンコード（mp4a.40.2）に対応していません。音のない動画は出力しません');
    if (s.config) { audioCfg.codec = s.config.codec || audioCfg.codec; }
  }

  let encError = null;
  let audioAdtsStripped = 0;
  let audioDurationUs = 0; // encoder-reported audio length (chunk durations)
  const venc = new VideoEncoder({
    output: (chunk, meta) => {
      try {
        if (meta && meta.decoderConfig && meta.decoderConfig.description && !vt.avcC)
          vt.avcC = new Uint8Array(meta.decoderConfig.description);
        const b = new Uint8Array(chunk.byteLength);
        chunk.copyTo(b);
        mux.addSample(vt, b, { duration: Math.max(1, Math.round((chunk.duration != null ? chunk.duration : 1e6 / fps))), key: chunk.type === 'key' });
      } catch (e) { encError = e; }
    },
    error: (e) => { encError = e; },
  });
  venc.configure(videoCfg);
  const aenc = new AudioEncoder({
    output: (chunk) => {
      try {
        let b = new Uint8Array(chunk.byteLength);
        chunk.copyTo(b);
        // The config requests raw AAC (aac.format 'aac'), but if
        // an implementation still hands back ADTS-framed chunks,
        // strip the framing: MP4 samples must be raw access units
        // (v21 stored ADTS frames verbatim and the audio track
        // was undecodable — the "video but no sound" report).
        const stripped = stripAdtsFrames(b);
        if (stripped.stripped) { audioAdtsStripped += stripped.frames; b = stripped.data; }
        if (!b.length) throw new Error('動画書き出し: 音声エンコード結果が空のチャンクでした');
        audioDurationUs += chunk.duration != null
          ? chunk.duration : Math.round(1024 * 1e6 / sr);
        mux.addSample(at, b, { duration: 1024, key: true }); // AAC AU = 1024 samples
      } catch (e) { encError = e; }
    },
    error: (e) => { encError = e; },
  });
  aenc.configure(audioCfg);
  // The audio track's AudioSpecificConfig is synthesized by the
  // muxer from sampleRate/channels (audioSpecificConfig in
  // mp4-muxer.js — for AAC-LC 44.1kHz stereo that is 0x1210,
  // byte-identical to what Chromium reports). An encoder-provided
  // description is deliberately NOT embedded: WebCodecs encoders
  // expose no readable config, and on some engines the metadata
  // description is a full ES_Descriptor "magic cookie" rather
  // than a bare ASC, which would corrupt the esds if embedded.

  let canvas, g;
  if (typeof OffscreenCanvas !== 'undefined') {
    canvas = new OffscreenCanvas(width, height);
  } else {
    canvas = document.createElement('canvas');
    canvas.width = width; canvas.height = height;
  }
  g = canvas.getContext('2d');
  if (!g) throw new Error('動画書き出し: 描画コンテキストが取得できませんでした');

  const fmtT = (sec) => {
    const m = Math.floor(sec / 60), s = sec - m * 60;
    return `${m}:${s.toFixed(1).padStart(4, '0')}`;
  };
  // The audio stream is the eyecatch's silence followed by the
  // song PCM (v37): stream frame s < eye.silenceFrames is 0,
  // beyond that it is pcm frame (s - eye.silenceFrames). The
  // AudioData timestamps are stream positions, so the song
  // starts exactly at the eyecatch's end in both tracks.
  const totalAudioFrames = eye.silenceFrames + pcm.frames;
  let audioFed = 0;
  const feedAudioUpTo = (frameLimit) => {
    while (audioFed < totalAudioFrames && audioFed < frameLimit) {
      const n = Math.min(1024, totalAudioFrames - audioFed);
      const buf = new Float32Array(n * 2);
      const s0 = Math.max(audioFed, eye.silenceFrames);
      const s1 = Math.min(audioFed + n, totalAudioFrames);
      if (s1 > s0) {
        const src = s0 - eye.silenceFrames, dst = s0 - audioFed, cnt = s1 - s0;
        buf.set(pcm.left.subarray(src, src + cnt), dst);
        buf.set(pcm.right.subarray(src, src + cnt), n + dst);
      }
      const ad = new AudioData({
        format: 'f32-planar', sampleRate: sr, numberOfFrames: n,
        numberOfChannels: 2, timestamp: Math.round(audioFed * 1e6 / sr),
        data: buf.buffer,
      });
      aenc.encode(ad);
      ad.close();
      audioFed += n;
    }
  };

  // One main-part frame at song-relative time tSec. The clock
  // text and the progress bar run on the FULL timeline
  // (eyecatch included); everything visual is song-relative.
  const buildSongView = (tSec) => {
    const center = Math.round(tSec * sr);
    const view = {
      style, title, fileName,
      timeText: `${fmtT(eye.seconds + tSec)} / ${fmtT(totalSeconds)}`,
      loopText: pcm.budget.hasLoop ? `LOOP x${loopCount}` : '',
      progress: totalSeconds > 0 ? (eye.seconds + tSec) / totalSeconds : 0,
      loopFrom,
    };
    if (style === 'unified') {
      const tick = displayTickAt(song, pcm.budget, tSec);
      view.unified = {
        roll, tSec,
        states: channelStatesAt(timeline, tick),
        moduleMuted: options.moduleMuted || null,
        bands: computeBands(pcm.left, pcm.right, center, sr),
        // Oscilloscope: a 50 ms window of the rendered PCM
        // centred on the frame (the mock draws it from the
        // real waveform, so the picture follows the song).
        scope: computeWaveform(pcm.left, pcm.right,
          Math.max(0, center - Math.round(sr / 40)), Math.round(sr / 20), 122),
        bpm: tempoAtTick(song, tick),
        moduleText, metaText,
      };
    } else if (style === 'wave') {
      view.wave = computeWaveform(pcm.left, pcm.right, Math.floor(tSec * sr), Math.ceil(sr / fps), 256);
    } else if (style === 'grid') {
      view.channels = channelStatesAt(timeline, displayTickAt(song, pcm.budget, tSec));
    } else {
      view.bands = computeBands(pcm.left, pcm.right, center, sr);
    }
    return view;
  };

  try {
    for (let i = 0; i < totalFrames; i++) {
      if (encError) throw encError;
      if (shouldCancel && shouldCancel()) {
        try { venc.close(); } catch { /* ignore */ }
        try { aenc.close(); } catch { /* ignore */ }
        return { cancelled: true };
      }
      if (i < eye.frames) {
        // Eyecatch frame. During the closing crossfade the
        // song's first frame is drawn underneath and the card
        // dissolves over it.
        const tEye = i / fps;
        if (eyecatchPhaseAt(tEye, eye.seconds).outP > 0)
          drawVideoFrame(g, width, height, buildSongView(0));
        drawEyecatchFrame(g, width, height, {
          eyecatch: { title: eyeTitle, chips: eyeChips, t: tEye, dur: eye.seconds },
        });
      } else {
        drawVideoFrame(g, width, height, buildSongView((i - eye.frames) / fps));
      }
      const vf = new VideoFrame(canvas, {
        timestamp: Math.round(i * 1e6 / fps),
        duration: frameDurUs(i),
      });
      venc.encode(vf, { keyFrame: i % (fps * 5) === 0 });
      vf.close();
      feedAudioUpTo(Math.floor((i + 1) * sr / fps));
      while (venc.encodeQueueSize > 10 || aenc.encodeQueueSize > 10) await yieldNow();
      if (i % 10 === 0) {
        if (onProgress) onProgress(0.3 + 0.67 * (i / totalFrames));
        await yieldNow();
      }
    }
    feedAudioUpTo(totalAudioFrames);
    await venc.flush();
    await aenc.flush();
    if (encError) throw encError;
  } finally {
    try { venc.close(); } catch { /* already closed */ }
    try { aenc.close(); } catch { /* already closed */ }
  }
  // Correct the last AAC sample's duration: every AU was booked
  // as 1024 samples, but the final AU may cover fewer (and the
  // encoder may pad). Clamp the audio track's total to the fed
  // frame count (eyecatch silence + song) so the track duration
  // matches the full soundtrack.
  if (at.samples.length) {
    const booked = at.samples.length * 1024;
    const last = at.samples[at.samples.length - 1];
    last.duration = Math.max(1, last.duration - (booked - totalAudioFrames));
  }
  // Completion guard (v22): both tracks must be present and the
  // encoder-reported audio length must cover the video — a silent
  // or truncated soundtrack fails the export instead of shipping.
  // Lengths are the FULL totals (eyecatch + song) on both sides.
  assertExportComplete({
    videoSamples: vt.samples.length,
    audioSamples: at.samples.length,
    audioSeconds: audioDurationUs / 1e6,
    videoSeconds: totalSeconds,
  });
  if (onProgress) onProgress(0.99);
  const data = mux.finalize();
  if (onProgress) onProgress(1);
  return {
    data, seconds: totalSeconds, songSeconds: pcm.seconds,
    eyecatchSeconds: eye.seconds, eyecatchFrames: eye.frames,
    frames: totalFrames,
    width, height, fps, videoSamples: vt.samples.length, audioSamples: at.samples.length,
    audioAdtsStripped,
  };
}
