// Shift_JIS encoder (2026-12-22, developer request batch 1).
//
// The platform ships a Shift_JIS DECODER (TextDecoder) but no
// encoder, and the MML files this player handles are Shift_JIS, so
// downloads are written back as Shift_JIS. The code map is built
// lazily by decoding every valid byte / byte pair with
// TextDecoder('shift_jis') and inverting the result -- no embedded
// tables, no external data.
//
// encodeSjis(text) -> { bytes: Uint8Array, replaced: number }
// Characters with no Shift_JIS representation are written as '?'
// (0x3F) and counted in `replaced` so the caller can log the loss.
// Line breaks are written as CRLF, the line ending of every real
// mmldrv2 file (the genuine parser accepts LF too; CRLF is what the
// ecosystem produces). Editor textarea values only ever contain
// '\n', so the conversion is unambiguous.

let sjisMap = null;

function buildMap() {
  sjisMap = new Map();
  const dec = new TextDecoder('shift_jis');
  const put = (ch, bytes) => { if (ch && !sjisMap.has(ch)) sjisMap.set(ch, bytes); };
  // Single bytes: ASCII range and halfwidth katakana (0xA1-0xDF).
  for (let b = 0x00; b < 0x80; b++) put(dec.decode(new Uint8Array([b])), [b]);
  for (let b = 0xA1; b <= 0xDF; b++) put(dec.decode(new Uint8Array([b])), [b]);
  // Double-byte characters: lead 0x81-0x9F / 0xE0-0xFC, trail
  // 0x40-0x7E / 0x80-0xFC.
  const pair = new Uint8Array(2);
  for (let b0 = 0x81; b0 <= 0xFC; b0++) {
    if (b0 >= 0xA0 && b0 <= 0xDF) continue;
    pair[0] = b0;
    for (let b1 = 0x40; b1 <= 0xFC; b1++) {
      if (b1 === 0x7F) continue;
      pair[1] = b1;
      const ch = dec.decode(pair);
      if (ch.length === 1 && ch !== '�') put(ch, [b0, b1]);
    }
  }
  // WHATWG decodes 0x5C as U+005C and 0x7E as U+007E, but files for
  // the genuine (Windows) tools also use those bytes for the yen
  // sign and the overline; map both code points onto the same bytes.
  sjisMap.set('¥', [0x5C]);
  sjisMap.set('‾', [0x7E]);
}

export function encodeSjis(text) {
  if (!sjisMap) buildMap();
  const out = [];
  let replaced = 0;
  for (const ch of text) {
    if (ch === '\n') { out.push(0x0D, 0x0A); continue; }
    if (ch === '\r') continue; // textarea values carry no CR; guard anyway
    const bytes = sjisMap.get(ch);
    if (bytes) out.push(...bytes);
    else { out.push(0x3F); replaced++; }
  }
  return { bytes: new Uint8Array(out), replaced };
}
