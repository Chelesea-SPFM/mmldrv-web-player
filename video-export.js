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

import { APP_VERSION } from './version.js?v=v23';
import {
  EXPORT_SAMPLE_RATE, loadEngineClass, renderSongToPcm,
  applyFadeOut, audibleFrames, loopBudget,
} from './wav-export.js?v=v23';
import { Mp4Muxer } from './mp4-muxer.js?v=v23';
import { tickToSec } from './compiler.js?v=v23';

// Generation marker (same pattern as wav-export, v19): app.js
// compares this against its own APP_VERSION before every video
// export, so a stale copy of this module mixed into a newer page
// (partial upload / never-reloaded tab) aborts loudly instead of
// producing a plausible-looking wrong file.
export const VIDEO_EXPORT_MODULE_VERSION = APP_VERSION;

export const VIDEO_STYLES = ['spectrum', 'wave', 'grid'];
export const VIDEO_STYLE_LABELS = { spectrum: 'SPECTRUM', wave: 'WAVEFORM', grid: 'CH GRID' };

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
export function buildChannelTimeline(song, built) {
  const meta = new Map(song.channels.map(c => [`${c.module}:${c.ch}`, c]));
  const out = [];
  for (const co of built.channelOps || []) {
    const ch = meta.get(`${co.module}:${co.ch}`);
    if (!ch) continue;
    const chip = (song.modules && song.modules[co.module]) || ch.chip || '';
    const notes = [];
    for (const e of ch.events) {
      if (e.type !== 'note') continue;
      notes.push({
        start: e.tick,
        end: e.tick + Math.max(1, e.gate || e.dur || 0),
        vol: e.vol127 != null ? e.vol127 / 127 : (e.vol != null ? e.vol : 0.8),
      });
    }
    out.push({
      module: co.module, ch: co.ch, chip,
      pcm: chip === 'SPW' || chip === 'SPPCM',
      notes,
    });
  }
  return out;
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

// ---------- frame drawing (Canvas2D-like context) ----------
// view: { style, title, fileName, timeText, loopText, progress,
//         loopFrom (0..1|null), bands, wave, channels }
export function drawVideoFrame(g, W, H, view) {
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
  const totalFrames = Math.max(1, Math.ceil(pcm.seconds * fps));
  const frameDurUs = (i) => Math.round((i + 1) * 1e6 / fps) - Math.round(i * 1e6 / fps);
  const loopFrom = pcm.budget.hasLoop
    ? tickToSec(song, pcm.budget.loopStartTick) / pcm.seconds : null;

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
  let audioFed = 0;
  const feedAudioUpTo = (frameLimit) => {
    while (audioFed < pcm.frames && audioFed < frameLimit) {
      const n = Math.min(1024, pcm.frames - audioFed);
      const buf = new Float32Array(n * 2);
      buf.set(pcm.left.subarray(audioFed, audioFed + n), 0);
      buf.set(pcm.right.subarray(audioFed, audioFed + n), n);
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

  try {
    for (let i = 0; i < totalFrames; i++) {
      if (encError) throw encError;
      if (shouldCancel && shouldCancel()) {
        try { venc.close(); } catch { /* ignore */ }
        try { aenc.close(); } catch { /* ignore */ }
        return { cancelled: true };
      }
      const tSec = i / fps;
      const center = Math.round(tSec * sr);
      const view = {
        style, title, fileName,
        timeText: `${fmtT(tSec)} / ${fmtT(pcm.seconds)}`,
        loopText: pcm.budget.hasLoop ? `LOOP x${loopCount}` : '',
        progress: pcm.seconds > 0 ? tSec / pcm.seconds : 0,
        loopFrom,
      };
      if (style === 'wave') {
        view.wave = computeWaveform(pcm.left, pcm.right, Math.floor(tSec * sr), Math.ceil(sr / fps), 256);
      } else if (style === 'grid') {
        view.channels = channelStatesAt(timeline, displayTickAt(song, pcm.budget, tSec));
      } else {
        view.bands = computeBands(pcm.left, pcm.right, center, sr);
      }
      drawVideoFrame(g, width, height, view);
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
    feedAudioUpTo(pcm.frames);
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
  // frame count so the track duration matches the soundtrack.
  if (at.samples.length) {
    const booked = at.samples.length * 1024;
    const last = at.samples[at.samples.length - 1];
    last.duration = Math.max(1, last.duration - (booked - pcm.frames));
  }
  // Completion guard (v22): both tracks must be present and the
  // encoder-reported audio length must cover the video — a silent
  // or truncated soundtrack fails the export instead of shipping.
  assertExportComplete({
    videoSamples: vt.samples.length,
    audioSamples: at.samples.length,
    audioSeconds: audioDurationUs / 1e6,
    videoSeconds: pcm.seconds,
  });
  if (onProgress) onProgress(0.99);
  const data = mux.finalize();
  if (onProgress) onProgress(1);
  return {
    data, seconds: pcm.seconds, frames: totalFrames,
    width, height, fps, videoSamples: vt.samples.length, audioSamples: at.samples.length,
    audioAdtsStripped,
  };
}
