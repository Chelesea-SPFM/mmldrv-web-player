// Minimal MP4 (ISO-BMFF) muxer (v21, 2026-12-25) — written from
// scratch for the video export, no external libraries. It takes
// already-encoded samples (H.264 access units from WebCodecs
// VideoEncoder in AVC format, AAC frames from AudioEncoder) and
// assembles a faststart-free, moov-after-mdat file:
//
//   ftyp | mdat (64-bit largesize header) | moov
//
// One sample = one chunk, so stsc is a single entry and every
// chunk offset is computable before moov is written (moov sits
// after mdat, so its size never shifts sample offsets). Chunk
// offsets use stco, or co64 when any offset would exceed 32 bits.
// All timestamps are derived from per-sample durations in each
// track's own timescale: video uses 1,000,000 (microseconds, the
// WebCodecs timestamp unit), audio uses its sample rate (so a
// duration is just a frame count). The movie timescale is 1000.
//
// Creation/modification times are written as 0 (deterministic
// output for identical input — the unit verification relies on
// it, and players accept 0).
//
// Container compatibility (v23, 2026-12-25): the v22 files were
// healthy streams (ffmpeg decoded real audio from them) but
// Windows Media Player (Media Foundation) treated them as
// music files with no sound and a wrong duration. A box-level
// diff against an ffmpeg remux of the SAME streams pinned the
// divergence to the sample entries / esds, and this muxer now
// matches ffmpeg's structure there:
//   - esds: ES_ID is the audio track's ID (was 0 — a reserved
//     value), every descriptor length uses ffmpeg's 4-byte
//     long form, and maxBitrate/avgBitrate are MEASURED from
//     the samples (was a fixed nominal 192000).
//   - btrt boxes in BOTH sample entries (avc1 and mp4a) with
//     the same measured bitrates, as ffmpeg writes them.
//   - colr (nclx) in avc1 when the caller supplies the colour
//     description (the exporter passes the BT.709 set its
//     encoder actually produces — see src/video-export.js).
// The measured bitrate formula — floor(totalBytes * 8 *
// timescale / durationUnits) for both max and avg — reproduces
// ffmpeg's values exactly for the video track and for the
// audio maxBitrate of the reference file; ffmpeg's audio
// avgBitrate differs by 2 bit/s (its own rounding path),
// which is documented in WORKLOG v23 and is immaterial.

function u8(...bytes) { return Uint8Array.from(bytes); }
function str4(s) { return Uint8Array.from([...s].map(c => c.charCodeAt(0))); }
function concat(parts) {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}
function box(type, ...payloads) {
  const body = concat(payloads);
  const out = new Uint8Array(8 + body.length);
  const v = new DataView(out.buffer);
  v.setUint32(0, out.length);
  out.set(str4(type), 4);
  out.set(body, 8);
  return out;
}
function fullBox(type, version, flags, ...payloads) {
  return box(type, u8(version, (flags >> 16) & 0xff, (flags >> 8) & 0xff, flags & 0xff), ...payloads);
}
function u16be(n) { const b = new Uint8Array(2); new DataView(b.buffer).setUint16(0, n); return b; }
function u32be(n) { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n); return b; }
function u64be(n) {
  const b = new Uint8Array(8);
  const v = new DataView(b.buffer);
  v.setUint32(0, Math.floor(n / 4294967296));
  v.setUint32(4, n % 4294967296);
  return b;
}
// MP4 descriptor length in ffmpeg's form (v23): ALWAYS the
// 4-byte long form (0x80 0x80 0x80 0xNN for the payload sizes
// used here). The compact 1-byte form is valid MPEG-4 systems
// syntax, but ffmpeg writes the long form and strict container
// readers follow ffmpeg — see the header note.
function descLen(n) {
  return u8(
    0x80 | ((n >> 21) & 0x7f), 0x80 | ((n >> 14) & 0x7f),
    0x80 | ((n >> 7) & 0x7f), n & 0x7f);
}
function descriptor(tag, payload) {
  return concat([u8(tag), descLen(payload.length), payload]);
}

const UNITY_MATRIX = concat([
  u32be(0x00010000), u32be(0), u32be(0),
  u32be(0), u32be(0x00010000), u32be(0),
  u32be(0), u32be(0), u32be(0x40000000),
]);

// AudioSpecificConfig for AAC when the encoder did not hand us
// one: object type 2 (AAC LC) + sampling index + channel count.
const SR_INDEX = {
  96000: 0, 88200: 1, 64000: 2, 48000: 3, 44100: 4, 32000: 5,
  24000: 6, 22050: 7, 16000: 8, 12000: 9, 11025: 10, 8000: 11, 7350: 12,
};
export function audioSpecificConfig(sampleRate, channels) {
  const idx = SR_INDEX[sampleRate];
  if (idx === undefined) throw new Error(`mp4-muxer: unsupported sample rate ${sampleRate}`);
  const v = (2 << 11) | (idx << 7) | ((channels & 0xf) << 3);
  return u8((v >> 8) & 0xff, v & 0xff);
}

// Measured bitrates for a track, computed from the samples
// themselves (v23): floor(totalBytes * 8 * timescale /
// durationUnits), used for BOTH max and avg — the same value
// ffmpeg's remux writes for the video track and (within its
// 2 bit/s rounding difference on audio avg) for audio. The
// nominal encoder bitrate is NOT used: a fixed 192000 in the
// v21/v22 esds understated the real ~195k of the actual file.
function measuredBitrates(track) {
  const totalBytes = track.samples.reduce((a, s) => a + s.data.length, 0);
  const durUnits = trackDurationUnits(track);
  const avg = durUnits > 0 ? Math.floor(totalBytes * 8 * track.timescale / durUnits) : 0;
  return { maxBitrate: avg, avgBitrate: avg };
}

// btrt (MPEG-4 bitrate box): bufferSizeDB + max/avg bitrate.
// ffmpeg writes one into BOTH sample entries (v23).
function btrtBox(track) {
  const { maxBitrate, avgBitrate } = measuredBitrates(track);
  return box('btrt', u32be(0), u32be(maxBitrate), u32be(avgBitrate));
}

function buildEsds(track) {
  const { maxBitrate, avgBitrate } = measuredBitrates(track);
  const decSpecific = descriptor(0x05, track.asc);
  // The DecoderSpecificInfo is NESTED INSIDE the
  // DecoderConfigDescriptor (its declared length covers it) —
  // the ISO 14496-1 layout ffmpeg writes (v23; our earlier
  // files placed it as a sibling with the config length set
  // to the bare 13-byte body, which lenient parsers accept
  // and strict ones misread).
  const decConfig = descriptor(0x04, concat([
    u8(0x40, 0x15),                 // objectTypeIndication = AAC, streamType = audio
    u8(0, 0, 0),                    // bufferSizeDB
    u32be(maxBitrate), u32be(avgBitrate),
    decSpecific,
  ]));
  const slConfig = descriptor(0x06, u8(0x02));
  // ES_ID = the track's own ID (v23; was 0, a reserved value
  // that strict readers reject).
  const es = descriptor(0x03, concat([u16be(track.id), u8(0), decConfig, slConfig]));
  return fullBox('esds', 0, 0, es);
}

function dinf() {
  const url = fullBox('url ', 0, 1); // self-contained
  const dref = fullBox('dref', 0, 0, u32be(1), url);
  return box('dinf', dref);
}

function stts(samples) {
  const runs = [];
  for (const s of samples) {
    const last = runs[runs.length - 1];
    if (last && last.duration === s.duration) last.count++;
    else runs.push({ count: 1, duration: s.duration });
  }
  return fullBox('stts', 0, 0, u32be(runs.length),
    ...runs.map(r => concat([u32be(r.count), u32be(r.duration)])));
}

function trackDurationUnits(track) {
  return track.samples.reduce((a, s) => a + s.duration, 0);
}

function stbl(track, chunkOffsets, useCo64) {
  const parts = [];
  // stsd
  if (track.kind === 'video') {
    const avc1 = box('avc1',
      u8(0, 0, 0, 0, 0, 0), u16be(1),              // reserved + data reference index
      u16be(0), u16be(0),                          // pre_defined + reserved
      u32be(0), u32be(0), u32be(0),                // pre_defined[3]
      u16be(track.width), u16be(track.height),
      u32be(0x00480000), u32be(0x00480000),        // 72 dpi
      u32be(0), u16be(1),                          // reserved + frame count
      u8(0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
         0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0), // compressor name (32 bytes, empty)
      u16be(0x0018), u16be(0xffff),                // depth + pre_defined
      box('avcC', track.avcC),                     // avcC box around the record
      // colr (nclx) + btrt, in ffmpeg's order (v23). colr is
      // emitted only when the caller supplied the colour
      // description the encoder actually used.
      ...(track.color ? [box('colr',
        str4('nclx'),
        u16be(track.color.primaries), u16be(track.color.transfer),
        u16be(track.color.matrix), u8(track.color.fullRange ? 0x80 : 0x00))] : []),
      btrtBox(track));
    parts.push(fullBox('stsd', 0, 0, u32be(1), avc1));
  } else {
    const mp4a = box('mp4a',
      u8(0, 0, 0, 0, 0, 0), u16be(1),
      u16be(0), u16be(0), u32be(0),                // version/revision/vendor
      u16be(track.channels), u16be(16),            // channel count + sample size
      u16be(0), u16be(0),                          // pre_defined + reserved
      u32be(track.sampleRate << 16),               // 16.16 fixed
      buildEsds(track),
      btrtBox(track));
    parts.push(fullBox('stsd', 0, 0, u32be(1), mp4a));
  }
  parts.push(stts(track.samples));
  if (track.kind === 'video') {
    const keys = [];
    track.samples.forEach((s, i) => { if (s.key) keys.push(i + 1); });
    if (keys.length && keys.length < track.samples.length)
      parts.push(fullBox('stss', 0, 0, u32be(keys.length), ...keys.map(u32be)));
  }
  // stsc: one chunk per sample, one entry covers the whole track
  parts.push(fullBox('stsc', 0, 0, u32be(1), u32be(1), u32be(1), u32be(1)));
  parts.push(fullBox('stsz', 0, 0, u32be(0), u32be(track.samples.length),
    ...track.samples.map(s => u32be(s.data.length))));
  if (useCo64) parts.push(fullBox('co64', 0, 0, u32be(chunkOffsets.length), ...chunkOffsets.map(u64be)));
  else parts.push(fullBox('stco', 0, 0, u32be(chunkOffsets.length), ...chunkOffsets.map(u32be)));
  return box('stbl', ...parts);
}

function trak(track, chunkOffsets, useCo64, movieTimescale) {
  const durUnits = trackDurationUnits(track);
  const durMovie = Math.round(durUnits * movieTimescale / track.timescale);
  const isVideo = track.kind === 'video';
  const tkhd = fullBox('tkhd', 0, 0x000007,
    u32be(0), u32be(0),                            // creation / modification
    u32be(track.id), u32be(0),                     // track id + reserved
    u32be(durMovie),
    u32be(0), u32be(0),                            // reserved[2]
    u16be(0), u16be(0),                            // layer + alternate group
    u16be(isVideo ? 0 : 0x0100), u16be(0),         // volume + reserved
    UNITY_MATRIX,
    u32be(isVideo ? track.width << 16 : 0),
    u32be(isVideo ? track.height << 16 : 0));
  const mdhd = fullBox('mdhd', 0, 0,
    u32be(0), u32be(0), u32be(track.timescale), u32be(durUnits),
    u16be(0x55c4), u16be(0));                      // language 'und' + pre_defined
  const hdlr = fullBox('hdlr', 0, 0,
    u32be(0), str4(isVideo ? 'vide' : 'soun'),
    u32be(0), u32be(0), u32be(0),
    concat([str4(isVideo ? 'VideoHandler' : 'SoundHandler'), u8(0)]));
  const mediaHeader = isVideo
    ? fullBox('vmhd', 0, 1, u16be(0), u16be(0), u16be(0), u16be(0))
    : fullBox('smhd', 0, 0, u16be(0), u16be(0));
  const minf = box('minf', mediaHeader, dinf(), stbl(track, chunkOffsets, useCo64));
  const mdia = box('mdia', mdhd, hdlr, minf);
  return box('trak', tkhd, mdia);
}

// Usage:
//   const mux = new Mp4Muxer();
//   const vt = mux.addVideoTrack({ width, height, color });
//     color (optional) = { primaries, transfer, matrix,
//     fullRange } — written as a colr (nclx) box in avc1.
//   const at = mux.addAudioTrack({ sampleRate, channels });
//     (esds/btrt bitrates are measured from the samples at
//     finalize time; the maxBitrate/avgBitrate options below
//     are accepted for compatibility and superseded.)
//   vt.avcC = <AVCDecoderConfigurationRecord bytes, i.e. the
//              WebCodecs decoderConfig.description>;  // before finalize()
//   at.asc = <AudioSpecificConfig bytes>;   // optional (computed when omitted)
//   mux.addSample(vt, bytes, { duration, key });
//   mux.addSample(at, bytes, { duration });
//   const file = mux.finalize();            // Uint8Array
export class Mp4Muxer {
  constructor() {
    this.tracks = [];
    this.order = []; // { track, sample } in add order = mdat order
  }
  addVideoTrack({ width, height, timescale = 1000000, color = null }) {
    const t = { kind: 'video', id: this.tracks.length + 1, width, height, timescale, samples: [], avcC: null, color };
    this.tracks.push(t);
    return t;
  }
  addAudioTrack({ sampleRate, channels, timescale = null, maxBitrate = 0, avgBitrate = 0 }) {
    const t = {
      kind: 'audio', id: this.tracks.length + 1, sampleRate, channels,
      timescale: timescale || sampleRate, samples: [], asc: null, maxBitrate, avgBitrate,
    };
    this.tracks.push(t);
    return t;
  }
  addSample(track, data, { duration, key = false }) {
    if (!(data instanceof Uint8Array)) data = new Uint8Array(data);
    if (!Number.isFinite(duration) || duration <= 0)
      throw new Error('mp4-muxer: sample duration must be a positive number');
    const s = { data, duration: Math.round(duration), key: !!key };
    track.samples.push(s);
    this.order.push({ track, sample: s });
    return s;
  }
  finalize() {
    const video = this.tracks.find(t => t.kind === 'video');
    if (video && !video.avcC) throw new Error('mp4-muxer: video track has no avcC (decoderConfigRecord)');
    for (const t of this.tracks) {
      if (!t.samples.length) throw new Error(`mp4-muxer: track ${t.id} has no samples`);
      if (t.kind === 'audio' && !t.asc) t.asc = audioSpecificConfig(t.sampleRate, t.channels);
    }
    const FTYP_SIZE = 32;
    const MDAT_HEADER = 16; // size=1 + 'mdat' + 64-bit largesize
    // Chunk offsets: each sample is one chunk, in add order.
    const offsetsByTrack = new Map(this.tracks.map(t => [t, []]));
    let cursor = FTYP_SIZE + MDAT_HEADER;
    let mdatPayload = 0;
    for (const { track, sample } of this.order) {
      offsetsByTrack.get(track).push(cursor);
      cursor += sample.data.length;
      mdatPayload += sample.data.length;
    }
    const useCo64 = cursor >= 4294967296;
    const movieTimescale = 1000;
    const movieDuration = Math.max(...this.tracks.map(t =>
      Math.round(trackDurationUnits(t) * movieTimescale / t.timescale)));
    const mvhd = fullBox('mvhd', 0, 0,
      u32be(0), u32be(0), u32be(movieTimescale), u32be(movieDuration),
      u32be(0x00010000),                             // rate 1.0
      u16be(0x0100), u16be(0),                       // volume + reserved
      u32be(0), u32be(0),                            // reserved[2]
      UNITY_MATRIX,
      u32be(0), u32be(0), u32be(0), u32be(0), u32be(0), u32be(0), // pre_defined[6]
      u32be(this.tracks.length + 1));                // next track id
    const moov = box('moov', mvhd,
      ...this.tracks.map(t => trak(t, offsetsByTrack.get(t), useCo64, movieTimescale)));
    const ftyp = box('ftyp',
      str4('isom'), u32be(0x00000200),
      str4('isom'), str4('iso2'), str4('avc1'), str4('mp41'));
    if (ftyp.length !== FTYP_SIZE) throw new Error('mp4-muxer: internal ftyp size mismatch');
    const mdatHeader = new Uint8Array(MDAT_HEADER);
    {
      const v = new DataView(mdatHeader.buffer);
      v.setUint32(0, 1);
      mdatHeader.set(str4('mdat'), 4);
      const total = MDAT_HEADER + mdatPayload;
      v.setUint32(8, Math.floor(total / 4294967296));
      v.setUint32(12, total % 4294967296);
    }
    return concat([ftyp, mdatHeader, ...this.order.map(o => o.sample.data), moov]);
  }
}
