// Play-along follow (v27, user request 2026-12-26: MMLの追っかけ
// 再生, note granularity): while a song plays, the editor highlights
// the source characters of every note that is currently sounding,
// across all channels, and scrolls to keep them in view.
//
// The compiler (v27) records each note event's source span as
// non-enumerable srcStart/srcEnd properties — absolute character
// offsets into the text that was compiled. This module turns a
// compiled song into a per-channel note index and answers, for a
// playback position, the set of source ranges to highlight.
//
// Playback position model: the engine's progress channel is (in
// tick terms) a longest channel; the UI's position is that
// channel's LOCAL tick plus a count of its loop wraps (see
// src/engine/worklet.js and the 'looped' messages in app.js). The
// unrolled position is local + wraps * (totalTicks - the progress
// channel's loop tick); every other channel's local position then
// follows from its own loop point, which is exactly how the
// per-channel looping engine plays them. Notes sound over
// [tick, tick + gate), the same interval the channel monitor uses.
//
// Editor-text mapping: the textarea normalizes CRLF/CR line
// endings to LF, so when the compiled text differs from the
// editor's text only by line endings, offsets are translated
// line by line (same line count, same column). Notes whose span
// cannot be mapped are dropped, never guessed.
//
// Pure module (no DOM), so tools/verify-follow.mjs can drive it.
import { APP_VERSION } from './version.js?v=v28';

export const FOLLOW_MODULE_VERSION = APP_VERSION;

function lineStartsOf(text) {
  const starts = [0];
  const re = /\r\n|\r|\n/g;
  let mm;
  while ((mm = re.exec(text))) starts.push(mm.index + mm[0].length);
  return starts;
}
function lineIndexOf(starts, off) {
  let lo = 0, hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= off) lo = mid; else hi = mid - 1;
  }
  return lo; // 0-based line index
}

// Build the follow index for a compiled song.
//   song, built: the compileSong() result pair
//   text:        the exact text that was compiled
//   editorText:  the text as the editor holds it (LF-normalized);
//                pass ta.value. When omitted, offsets are used
//                as-is (the popup compiles its own editor text,
//                so the two are identical there).
// Returns null when no channel carries any positioned note.
export function buildFollowIndex(song, built, text, editorText) {
  if (!song || !Array.isArray(song.channels) || typeof text !== 'string') return null;
  const srcStarts = lineStartsOf(text);
  const dstStarts = (typeof editorText === 'string' && editorText !== text)
    ? lineStartsOf(editorText) : null;
  // Map an absolute offset in the compiled text to the editor's
  // text; null when the line does not exist there.
  const mapOff = (off) => {
    if (!dstStarts) return off;
    const li = lineIndexOf(srcStarts, off);
    if (li >= dstStarts.length) return null;
    return dstStarts[li] + (off - srcStarts[li]);
  };
  const lineOf = (editorOff) => {
    const starts = dstStarts || srcStarts;
    return lineIndexOf(starts, editorOff) + 1; // 1-based
  };
  // Only channels that actually produce ops can sound (mirrors
  // buildChannelTimeline's restriction in video-export.js).
  const playable = new Set();
  if (built && Array.isArray(built.channelOps))
    for (const co of built.channelOps) playable.add(co.module + ':' + co.ch);
  const channels = [];
  for (const ch of song.channels) {
    if (playable.size && !playable.has(ch.module + ':' + ch.ch)) continue;
    const notes = [];
    for (const e of ch.events || []) {
      if (e.type !== 'note' || e.srcStart === undefined || e.srcStart === null) continue;
      const srcStart = mapOff(e.srcStart);
      const srcEnd = mapOff(e.srcEnd);
      if (srcStart === null || srcEnd === null || srcEnd <= srcStart) continue;
      notes.push({
        tick: e.tick,
        end: e.tick + Math.max(1, e.gate || e.dur || 0),
        srcStart, srcEnd,
        line: lineOf(srcStart),
      });
    }
    if (!notes.length) continue;
    notes.sort((a, b) => a.tick - b.tick || a.srcStart - b.srcStart);
    channels.push({
      module: ch.module, ch: ch.ch,
      loopTick: ch.loopTick ?? null,
      totalTicks: ch.totalTicks || 0,
      notes,
    });
  }
  if (!channels.length) return null;
  const totalTicks = song.totalTicks || 0;
  // The progress channel's loop point: a channel that reaches the
  // song's totalTicks and loops. (The worklet picks by end FRAME;
  // under a shared tempo map the longest-tick channel is the same
  // one in every real song here.)
  let progressLoopTick = null;
  for (const c of channels)
    if (c.totalTicks === totalTicks && c.loopTick !== null) { progressLoopTick = c.loopTick; break; }
  if (progressLoopTick === null)
    for (const ch of song.channels)
      if ((ch.totalTicks || 0) === totalTicks && ch.loopTick != null) { progressLoopTick = ch.loopTick; break; }
  return { totalTicks, progressLoopTick, channels };
}

// The source ranges sounding at progress-local `tick` after
// `loopCount` progress-channel wraps. Returns { ranges, firstLine }
// with ranges sorted and de-duplicated ([start, end) pairs in
// editor-text offsets) and firstLine the smallest 1-based line
// among them (null when nothing sounds).
export function followRangesAt(index, tick, loopCount) {
  if (!index) return { ranges: [], firstLine: null };
  const { totalTicks, progressLoopTick } = index;
  let unrolled = Math.max(0, tick | 0);
  if (loopCount > 0 && progressLoopTick !== null && totalTicks > progressLoopTick)
    unrolled += loopCount * (totalTicks - progressLoopTick);
  const seen = new Set();
  const ranges = [];
  let firstLine = null;
  for (const c of index.channels) {
    let local = unrolled;
    if (local >= c.totalTicks) {
      if (c.loopTick === null || c.totalTicks <= c.loopTick) continue; // ended for good
      local = c.loopTick + (local - c.loopTick) % (c.totalTicks - c.loopTick);
    }
    const notes = c.notes;
    let lo = 0, hi = notes.length - 1, hit = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (notes[mid].tick <= local) { hit = mid; lo = mid + 1; } else hi = mid - 1;
    }
    if (hit < 0) continue;
    const n = notes[hit];
    if (local >= n.end) continue;
    const key = n.srcStart + ':' + n.srcEnd;
    if (seen.has(key)) continue;
    seen.add(key);
    ranges.push([n.srcStart, n.srcEnd]);
    if (firstLine === null || n.line < firstLine) firstLine = n.line;
  }
  ranges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  return { ranges, firstLine };
}
