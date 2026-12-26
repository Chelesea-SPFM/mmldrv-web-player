// MML syntax highlighting for the editor, modelled on the editor
// bundled with mmldrv2 (the genuine editor):
//   third_party/mmldrv2src/mmldrv2src/mmldrv2/window/mmlwindow.cpp
//     m_Editor.SetComment(L"//", RGB(255,255,80));
//     m_Editor.SetLineColor(L'|', RGB(80,200,255));
//     m_Editor.SetLineColor(L'!', RGB(255,160,80));
//     m_Editor.AddColorWord(L"^[MG][0-9]*:[0-9]+(,[0-9]+)*",
//                           RGB(128,255,128), Regex);
//   and GTextEditor::DrawContent for the precedence rules:
//     - a line whose FIRST raw character has a line color is drawn
//       entirely in that color (it wins over comment and word colors);
//     - otherwise "//" starts a comment that runs to end of line;
//     - otherwise the channel-header regex colors only the matched
//       prefix at the start of the line; everything else is the
//       default text color (white on black in the genuine editor).
// The genuine editor deliberately has no finer token coloring (no
// per-command / per-note colors), so neither does this one.
//
// Pure functions, no DOM: returns per-line segment lists
// [{ text, cls }] with cls in:
//   '' (default) | 'pipe' | 'macro' | 'comment' | 'chan'
// CSS classes in index.html map these to the genuine RGB values.

const CHAN_HEADER = /^[MG][0-9]*:[0-9]+(,[0-9]+)*/;

// Mark the segments covered by a character range as selected
// (v16). The editor's visible glyphs live in the backdrop layer
// under a transparent-text textarea, so the native ::selection
// background — painted in the textarea's own layer, ABOVE the
// backdrop — covers the glyphs with an opaque block and the
// selection reads as an unreadable blue smear (the textarea's own
// glyphs are transparent). The backdrop therefore draws the
// selection itself: this returns the per-line segment lists with
// an extra `sel: true` flag on the pieces inside
// [selStart, selEnd), split at the range boundaries. Pure: the
// caller renders `sel` pieces with the selection background, so
// the glyphs stay visible on top of it. An empty range (caret
// only) returns the input unchanged.
export function markSelection(hl, selStart, selEnd) {
  if (!(selEnd > selStart)) return hl;
  let offset = 0;
  return hl.map(segs => {
    const lineStart = offset;
    offset += segs.reduce((n, s) => n + s.text.length, 0) + 1; // + '\n'
    const lineEnd = offset - 1;
    if (selEnd <= lineStart || selStart >= lineEnd) return segs;
    const out = [];
    let pos = lineStart;
    for (const s of segs) {
      const a = pos, b = pos + s.text.length;
      pos = b;
      if (b <= selStart || a >= selEnd) { out.push(s); continue; }
      const cutA = Math.max(a, selStart) - a;
      const cutB = Math.min(b, selEnd) - a;
      if (cutA > 0) out.push({ text: s.text.slice(0, cutA), cls: s.cls });
      out.push({ text: s.text.slice(cutA, cutB), cls: s.cls, sel: true });
      if (cutB < s.text.length) out.push({ text: s.text.slice(cutB), cls: s.cls });
    }
    return out;
  });
}

// Mark the segments covered by absolute character ranges as
// play-along highlights (v27): the follow feature (src/follow.js)
// reports the source ranges of the notes sounding right now, and
// the backdrop paints them with the .ed-play background, exactly
// like markSelection paints the selection — the glyphs stay on
// top and readable. `ranges` is a sorted list of [start, end)
// offsets into the full text; pieces keep their cls / sel flags.
// Pure, like markSelection.
export function markRanges(hl, ranges) {
  if (!ranges || !ranges.length) return hl;
  let offset = 0;
  return hl.map(segs => {
    const lineStart = offset;
    offset += segs.reduce((n, s) => n + s.text.length, 0) + 1; // + '\n'
    const lineEnd = offset - 1;
    const hits = [];
    for (const r of ranges) {
      if (r[1] <= lineStart) continue;
      if (r[0] >= lineEnd) break;
      hits.push(r);
    }
    if (!hits.length) return segs;
    const out = [];
    let pos = lineStart;
    for (const s of segs) {
      const a = pos, b = pos + s.text.length;
      pos = b;
      const cuts = new Set([0, s.text.length]);
      for ( const r of hits) {
        if (r[0] > a && r[0] < b) cuts.add(r[0] - a);
        if (r[1] > a && r[1] < b) cuts.add(r[1] - a);
      }
      const pts = [...cuts].sort((x, y) => x - y);
      for (let k = 0; k + 1 < pts.length; k++) {
        const p0 = pts[k], p1 = pts[k + 1];
        if (p0 === p1) continue;
        const piece = { text: s.text.slice(p0, p1), cls: s.cls };
        if (s.sel) piece.sel = true;
        const abs = a + p0;
        if (hits.some(r => r[0] <= abs && abs < r[1])) piece.play = true;
        out.push(piece);
      }
    }
    return out;
  });
}

export function highlightLine(line) {
  if (line.length === 0) return [{ text: '', cls: '' }];
  const first = line[0];
  if (first === '|') return [{ text: line, cls: 'pipe' }];
  if (first === '!') return [{ text: line, cls: 'macro' }];
  const ci = line.indexOf('//');
  const head = ci >= 0 ? line.slice(0, ci) : line;
  const segs = [];
  if (head.length) {
    const m = head.match(CHAN_HEADER);
    if (m) {
      segs.push({ text: m[0], cls: 'chan' });
      if (head.length > m[0].length) segs.push({ text: head.slice(m[0].length), cls: '' });
    } else {
      segs.push({ text: head, cls: '' });
    }
  }
  if (ci >= 0) segs.push({ text: line.slice(ci), cls: 'comment' });
  return segs.length ? segs : [{ text: '', cls: '' }];
}

export function highlightText(text) {
  return text.split('\n').map(highlightLine);
}
