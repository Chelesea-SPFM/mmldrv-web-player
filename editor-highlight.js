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
