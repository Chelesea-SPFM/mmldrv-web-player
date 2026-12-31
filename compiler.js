// mmldrv2 MML compiler (Phase 1-2, first iteration)
// Compiles mmldrv2-dialect MML text into per-channel note/event streams.
// Tick system: whole note = 768 ticks, quarter = 192 ticks (per manual).
// Supported (prioritized by what VALKEN/HYDDRA actually use):
//   |"title, |M module defs, |G group defs, |V/|v volume-range swap
//   (applied), |>/|< flags (recorded), mv module volume (applied),
//   @tone defs (OPN/OPM 2 + 4x11 numeric format), !macro defs (recursive,
//   point-of-use semantics: channel lines are macro-expanded with the
//   definitions in effect at their file position, so a redefinition only
//   affects later lines), P PCM loads, import (recorded, unresolved),
// v27: note events also carry their source span (absolute character
// offsets into the original text) as NON-ENUMERABLE srcStart/srcEnd
// properties, for the editor's play-along highlight (src/follow.js).
// Non-enumerable on purpose: JSON fingerprints of the compile output
// (tools/compile-fingerprint.mjs) and every deep-equal check see the
// exact same event objects as before — positions are metadata only
// and never change a tick, an op or a sound.
//   channel lines M<mod>:<chs> / G<grp>:, notes/rests with lengths
//   (divisor, %ticks, and bare >=100 = ticks, dots, ^ extensions),
//   & ties, [ ]n loops with / escape, \ (U+00A5) loop point,
//   t l o < > v V (+/-) q Q @ @P p D(detune) E(env) L(LFO) N F J
//   {portamento}, w/P on SSG channels (as reg events), y raw register writes.
// v26 (docs/COMMAND_AUDIT.md, from a full read of the genuine
// mmlparser.cpp / mmldrv.cpp): chords (:), ONCE_Q (%n), decimal
// tempos, |Q quantize modes / q in tick modes, |P pan modes, |<
// octave swap applied, |m + m masks, |TL, RV, T tone move,
// A/AC arpeggio, APL auto-portamento, ES/ESP/EG, S (SEMODE),
// R rhythm volume, yXX, y/w on FM channels, genuine initial
// volume (iVolume 64, iVol15 -1) and the RELATIVE_VOLUME /
// VOLUME_UP-DOWN state rules.
// Unsupported commands are counted in diagnostics, never fatal.
// Source lines are tracked throughout: hard errors carry err.line
// (1-based), and soft problems are reported in diagnostics.lineIssues
// as {line, message} for the editor UI (see PLAN.md, editor section).

export const WHOLE = 768;
export const QUARTER = 192;

// mmldrv2 source truth (third_party/mmldrv2src, chipdrv/mmldrv.cpp):
// the player's VOLUME15 command converts v (0..15) to the internal
// 0..127 volume through this exact table; non-FM channels instead use
// trunc(v*127/15), and the direct V command sets the 0..127 value
// itself. Drivers consume ev.vol127 (this integer) so the chip-side
// volume maths matches the original driver bit for bit.
export const VOL_TBL = [0, 89, 93, 95, 98, 101, 103, 106, 109, 110, 114, 117, 119, 122, 125, 127];

// Module type tokens accepted in a |M<n> <type> header — the FULL
// list the genuine parser accepts, from mmlparser.cpp setupParse()
// (the 'M' branch, lines 425-566 of the mmldrv2src copy). The
// genuine comparisons are exact and case-sensitive (getString()
// reads an [0-9a-zA-Z]+ token verbatim); this compiler has always
// upper-cased the token first, a deliberate leniency kept here.
// Each token resolves to a canonical chip name; `driver` names the
// playback driver that implements it in this player, or null for
// chips the genuine parser accepts but this player does not yet
// implement (those modules parse normally and are reported as
// unsupported — see the header handling in compileMML). `genuine`
// is the SCCI2 type constant and `channels` the channel count the
// genuine SoundData::addModule() assigns (sounddata.cpp). The
// genuine header has NO clock field (mmldrv2.txt: "|M[module no]
// [SoundChipName]"); the parser never calls SoundModule::setClock,
// so clocks here follow this player's established defaults
// (YM2151: first module 4 MHz, later ones 3.579545 MHz — the
// genuine Internal slot convention; YM2608: 7.9872 MHz).
// Full table with sources: docs/MODULE_TYPES.md.
export const MODULE_TYPES = {
  // token:      canonical    driver      genuine type        ch
  YM2608:  { canonical: 'YM2608',  driver: 'YM2608', genuine: 'SC2_TYPE_YM2608',  channels: 16 },
  OPNA:    { canonical: 'YM2608',  driver: 'YM2608', genuine: 'SC2_TYPE_YM2608',  channels: 16 },
  YM2151:  { canonical: 'YM2151',  driver: 'YM2151', genuine: 'SC2_TYPE_YM2151',  channels: 8 },
  OPM:     { canonical: 'YM2151',  driver: 'YM2151', genuine: 'SC2_TYPE_YM2151',  channels: 8 },
  SPW:     { canonical: 'SPW',     driver: 'SPW',    genuine: 'SC2_TYPE_SPW',     channels: 24 },
  SPPCM:   { canonical: 'SPPCM',   driver: 'SPW',    genuine: 'SC2_TYPE_SPPCM',   channels: 24 },
  SSG:     { canonical: 'SSG',     driver: 'SSG',    genuine: 'SC2_TYPE_AY8910',  channels: 3 },
  SCC:     { canonical: 'SCC',     driver: null,     genuine: 'SC2_TYPE_SCC',     channels: 5 },
  YM3526:  { canonical: 'YM3526',  driver: null,     genuine: 'SC2_TYPE_YM3526',  channels: 11 },
  OPL:     { canonical: 'YM3526',  driver: null,     genuine: 'SC2_TYPE_YM3526',  channels: 11 },
  YM3812:  { canonical: 'YM3812',  driver: null,     genuine: 'SC2_TYPE_YM3812',  channels: 11 },
  OPL2:    { canonical: 'YM3812',  driver: null,     genuine: 'SC2_TYPE_YM3812',  channels: 11 },
  YM2413:  { canonical: 'YM2413',  driver: null,     genuine: 'SC2_TYPE_YM2413',  channels: 11 },
  OPLL:    { canonical: 'YM2413',  driver: null,     genuine: 'SC2_TYPE_YM2413',  channels: 11 },
  YM2203:  { canonical: 'YM2203',  driver: 'YM2203', genuine: 'SC2_TYPE_YM2203',  channels: 6 },
  OPN:     { canonical: 'YM2203',  driver: 'YM2203', genuine: 'SC2_TYPE_YM2203',  channels: 6 },
  YM2612:  { canonical: 'YM2612',  driver: null,     genuine: 'SC2_TYPE_YM2612',  channels: 13 },
  OPN2:    { canonical: 'YM2612',  driver: null,     genuine: 'SC2_TYPE_YM2612',  channels: 13 },
  SN76489: { canonical: 'SN76489', driver: null,     genuine: 'SC2_TYPE_SN76489', channels: 4 },
  DCSG:    { canonical: 'SN76489', driver: null,     genuine: 'SC2_TYPE_SN76489', channels: 4 },
  Y8950:   { canonical: 'Y8950',   driver: null,     genuine: 'SC2_TYPE_Y8950',   channels: 12 },
  YM2610:  { canonical: 'YM2610',  driver: 'YM2610', genuine: 'SC2_TYPE_YM2610',  channels: 16 },
  OPNB:    { canonical: 'YM2610',  driver: 'YM2610', genuine: 'SC2_TYPE_YM2610',  channels: 16 },
  '8253':  { canonical: '8253',    driver: null,     genuine: 'SC2_TYPE_8253',    channels: 3 },
  YMF825:  { canonical: 'YMF825',  driver: null,     genuine: 'SC2_TYPE_YMF825',  channels: 16 },
  YMF262:  { canonical: 'YMF262',  driver: null,     genuine: 'SC2_TYPE_YMF262',  channels: 20 },
  OPL3:    { canonical: 'YMF262',  driver: null,     genuine: 'SC2_TYPE_YMF262',  channels: 20 },
  SAM2695: { canonical: 'SAM2695', driver: null,     genuine: 'SC2_TYPE_SAM2695', channels: 20 },
  MIDI:    { canonical: 'MIDI',    driver: null,     genuine: 'SC2_TYPE_MIDI',    channels: 20 },
  YM2414:  { canonical: 'YM2414',  driver: null,     genuine: 'SC2_TYPE_YM2414',  channels: 8 },
  OPZ:     { canonical: 'YM2414',  driver: null,     genuine: 'SC2_TYPE_YM2414',  channels: 8 },
};

const SEMI = { c: 0, d: 2, e: 4, f: 5, g: 7, a: 9, b: 11 };

function lengthToTicks(num, dots, defLen) {
  let base;
  if (num === null || num === undefined) base = WHOLE / defLen;
  else if (num <= 0) base = WHOLE / defLen;
  else base = WHOLE / num; // genuine getLength (mmlparser.cpp): a bare number
  // is ALWAYS a divisor (dTick = m_iToneLen / iLen); direct ticks need '%'.
  // The former "num >= 100 = ticks" rule was WRONG: it made HYDDRA's header
  // rests r192/r384/r128 add 188/382/122 phantom ticks per channel, shifting
  // e.g. the M3:2 snare +0.397 s late vs the genuine driver / YouTube
  // (measured 2026-12-22, see docs/SPW_AUDIT.md). VALKEN uses no such tokens.
  let mult = 1, add = 0.5;
  for (let i = 0; i < dots; i++) { mult += add; add /= 2; }
  return base * mult;
}

// Expand [ ... ]n loops (with / last-iteration escape) into a flat string.
// ¥ loop-point characters are preserved for the tokenizer.
//
// Genuine loop semantics (mmlparser.cpp + mmldrv.cpp): the parser compiles
// a loop body ONCE, baking each note/rest length into its token (CMD_TONE
// carries dTick), and the driver re-executes the same token stream on
// every pass. A default-length change (`l`) INSIDE the body therefore does
// NOT retro-act on the body's head when pass 2 starts — the head's lengths
// stay as compiled under the `l` in effect at the `[`. A purely textual
// expansion breaks this: copy 2 is re-parsed starting from the end-of-body
// `l`. PONR M1:7 is the concrete case: the bracket opened by `\[` at line
// 168 sits under l1 (its head is `rrrrrr` = 6 whole rests), the body sets
// l8 (lines 193/241), and textual re-expansion shortened pass 2's rests to
// 6×96=576 instead of 6×768=4608 — the melody repeated 4032 ticks early.
// To mirror the genuine bake-once semantics, track the default length
// while scanning and re-emit it at the start of every repetition after
// the first. (Octave/volume/Q/detune are runtime state in the genuine
// driver and DO carry across passes; the tokenizer's state threading
// through the expanded text already reproduces that, so only `l` — the
// one parse-time-baked state — is restored here.)
function expandLoops(s, state) {
  state = state || { len: 4 }; // st.len starts at 4 in parseChannel
  let out = '', i = 0;
  while (i < s.length) {
    if (s[i] === '[') {
      let depth = 1, j = i + 1;
      while (j < s.length && depth > 0) {
        if (s[j] === '[') depth++;
        else if (s[j] === ']') depth--;
        j++;
      }
      const inner = s.slice(i + 1, j - 1);
      let num = '';
      while (j < s.length && (s[j] === ' ' || s[j] === '\t')) j++; // "] 54" form occurs in real songs
      while (j < s.length && /[0-9]/.test(s[j])) num += s[j++];
      const count = num ? parseInt(num, 10) : 2;
      // split inner at top-level '/'
      let esc = -1, d = 0;
      for (let k = 0; k < inner.length; k++) {
        if (inner[k] === '[') d++;
        else if (inner[k] === ']') d--;
        else if (inner[k] === '/' && d === 0) { esc = k; break; }
      }
      const head = esc >= 0 ? inner.slice(0, esc) : inner;
      const tail = esc >= 0 ? inner.slice(esc + 1) : '';
      const lenAtOpen = state.len;
      for (let n = 0; n < count; n++) {
        if (n > 0) {
          // Repetitions re-enter the body under the default length in
          // effect at the `[` (genuine: lengths were baked at first parse).
          out += 'l' + lenAtOpen + ' ';
          state.len = lenAtOpen;
        }
        out += expandLoops(head, state);
        if (n < count - 1) out += expandLoops(tail, state);
      }
      i = j;
    } else if (s[i] === ']') { i++; }
    else {
      if (s[i] === 'l') {
        // Mirror the tokenizer's readNum: spaces/tabs may precede the value.
        let k = i + 1;
        while (k < s.length && (s[k] === ' ' || s[k] === '\t')) k++;
        let num = '';
        while (k < s.length && /[0-9]/.test(s[k])) num += s[k++];
        if (num) state.len = parseInt(num, 10);
      }
      out += s[i++];
    }
  }
  return out;
}

// ---------- source-position tracking (v27) ----------
// A parallel "origins" array is carried alongside the text through
// every expansion stage: origins[k] is the absolute character offset
// in the ORIGINAL MML text that produced character k of the working
// string, or -1 for characters an expansion synthesized (the 'l<n> '
// re-emitted at loop repetitions, macro reference digits, ...).
// The tracked expansions below are literal transcriptions of the
// untracked ones; compileChannel cross-checks their output text
// against the untracked result and drops the origins (never the
// music) if they ever disagree.
function rangeOrigins(start, len) {
  const o = new Array(len);
  for (let k = 0; k < len; k++) o[k] = start + k;
  return o;
}
function syntheticOrigins(len) {
  return new Array(len).fill(-1);
}
// Attach a source span to a note event as non-enumerable, writable
// properties (writable so a tie merge can extend srcEnd in place).
function setSrcPos(ev, start, end) {
  if (start === null || start === undefined || end === null || end === undefined || end <= start) return;
  Object.defineProperty(ev, 'srcStart', { value: start, writable: true, enumerable: false, configurable: true });
  Object.defineProperty(ev, 'srcEnd', { value: end, writable: true, enumerable: false, configurable: true });
}
// Tracked twin of expandLoops (same state threading, same output).
function expandLoopsTracked(s, origins, state) {
  state = state || { len: 4 };
  let out = '', i = 0;
  const outO = [];
  const pushText = (t, o) => { out += t; for (let k = 0; k < o.length; k++) outO.push(o[k]); };
  while (i < s.length) {
    if (s[i] === '[') {
      let depth = 1, j = i + 1;
      while (j < s.length && depth > 0) {
        if (s[j] === '[') depth++;
        else if (s[j] === ']') depth--;
        j++;
      }
      const inner = s.slice(i + 1, j - 1);
      const innerO = origins.slice(i + 1, j - 1);
      let num = '';
      while (j < s.length && (s[j] === ' ' || s[j] === '\t')) j++;
      while (j < s.length && /[0-9]/.test(s[j])) num += s[j++];
      const count = num ? parseInt(num, 10) : 2;
      let esc = -1, d = 0;
      for (let k = 0; k < inner.length; k++) {
        if (inner[k] === '[') d++;
        else if (inner[k] === ']') d--;
        else if (inner[k] === '/' && d === 0) { esc = k; break; }
      }
      const head = esc >= 0 ? inner.slice(0, esc) : inner;
      const headO = esc >= 0 ? innerO.slice(0, esc) : innerO;
      const tail = esc >= 0 ? inner.slice(esc + 1) : '';
      const tailO = esc >= 0 ? innerO.slice(esc + 1) : [];
      const lenAtOpen = state.len;
      for (let n = 0; n < count; n++) {
        if (n > 0) {
          const ins = 'l' + lenAtOpen + ' ';
          pushText(ins, syntheticOrigins(ins.length));
          state.len = lenAtOpen;
        }
        const rh = expandLoopsTracked(head, headO, state);
        pushText(rh.text, rh.origins);
        if (n < count - 1) {
          const rt = expandLoopsTracked(tail, tailO, state);
          pushText(rt.text, rt.origins);
        }
      }
      i = j;
    } else if (s[i] === ']') { i++; }
    else {
      if (s[i] === 'l') {
        let k = i + 1;
        while (k < s.length && (s[k] === ' ' || s[k] === '\t')) k++;
        let num = '';
        while (k < s.length && /[0-9]/.test(s[k])) num += s[k++];
        if (num) state.len = parseInt(num, 10);
      }
      out += s[i]; outO.push(origins[i]); i++;
    }
  }
  return { text: out, origins: outO };
}

export function compileMML(text) {
  const song = {
    title: '', modules: {}, moduleDefs: {}, tones: {}, waves: {}, macros: {}, pcm: {},
    groups: {}, tempoMap: [[0, 120]], channels: [],
    diagnostics: { unsupported: {}, notes: [], lineIssues: [] },
  };
  const diag = (k) => { song.diagnostics.unsupported[k] = (song.diagnostics.unsupported[k] || 0) + 1; };

  const chanData = new Map(); // "mod:ch" -> {module, ch, parts: [{text, line}]}
  const groupRefs = []; // G-line references, resolved after the parse (groups may be defined later in the file)
  let pendingTone = null; // {num, rows: []}
  let pendingWave = null; // {num, values: [], line} — @w wavetable (v32)
  const flags = { volSwap: false, octSwap: false, qMode: 0, panMode: 0, tlMode: false };
  const pendingMasks = []; // |m setup-mask specs, resolved once all |M lines are known

  const flushTone = () => {
    if (!pendingTone) return;
    const rows = pendingTone.rows;
    if (rows.length >= 5 && rows[0].length === 2 && rows.slice(1).every(r => r.length >= 11)) {
      song.tones[pendingTone.num] = {
        al: rows[0][0], fb: rows[0][1],
        ops: rows.slice(1, 5).map(r => r.slice(0, 11)), // AR DR SR RR SL TL KS ML DT1 DT2 AMS
      };
    } else {
      song.diagnostics.notes.push(`tone @${pendingTone.num}: unexpected format (${rows.length} numeric lines)`);
      song.diagnostics.lineIssues.push({ line: pendingTone.line ?? null, message: `音色 @${pendingTone.num} の定義形式が不正です（数値行 ${rows.length} 行）` });
    }
    pendingTone = null;
  };

  // @w wavetable definitions (v32, genuine getWaveParamater in
  // mmlparser.cpp): exactly 32 signed-byte values (-128..127),
  // read from the token stream after the "@w<n>" line — commas,
  // spaces and line breaks are all separators, comment and blank
  // lines are skipped. Fewer than 32 values before the next
  // construct is a hard error in the genuine parser; here it is a
  // line diagnostic and the definition is dropped (the channel
  // then reports the tone as a missing sample, like an undefined
  // @ tone on an SPW channel).
  const flushWave = () => {
    if (!pendingWave) return;
    if (pendingWave.values.length >= 32) {
      song.waves[pendingWave.num] = pendingWave.values.slice(0, 32);
    } else if (pendingWave.values.length > 0) {
      song.diagnostics.lineIssues.push({ line: pendingWave.line ?? null, message: `波形 @w${pendingWave.num} の値が32個に足りません（${pendingWave.values.length}個）` });
    }
    pendingWave = null;
  };

  // Point-of-use macro expansion: a channel line is expanded with the
  // macro table as it stands at that line's file position. VALKEN
  // defines !104 twice (intro block and [A] block) with different
  // bodies and uses each after its own definition; the previous
  // compile-everything-at-the-end pass applied the LAST definition to
  // every use, which played the [A] body in the intro bar and, because
  // that body nets +2 octaves, left the bass two octaves high from
  // tick 5760 to the end of the song (bass desync investigation,
  // 2026-12-21). Neither test song references a macro before its
  // definition, so expanding at use time is safe here; any leftover
  // !n refs (forward references) still fall back to the final table
  // in compileChannel.
  const expandMacrosAtUse = (str, depth = 0) => {
    if (depth > 16) return str;
    return str.replace(/!(\d+)/g, (whole, num) => {
      if (song.macros[num] === undefined) { diag('macro:undefined!' + num); return ''; }
      return expandMacrosAtUse(song.macros[num], depth + 1);
    });
  };
  // Tracked twin of expandMacrosAtUse (v27): same expansion, but
  // carries the origins array alongside. It never calls diag (the
  // untracked pass already did) and returns null when a macro in
  // the chain has no recorded origins, so the caller can drop the
  // positions for that line instead of guessing.
  const macroOrigins = new Map(); // num -> origins of the CURRENT body (point-of-use)
  const expandMacrosAtUseTracked = (str, origins, depth = 0) => {
    if (depth > 16) return { text: str, origins };
    const re = /!(\d+)/g;
    let out = '', last = 0, mm;
    const outO = [];
    const pushRange = (a, b) => { out += str.slice(a, b); for (let k = a; k < b; k++) outO.push(origins[k]); };
    while ((mm = re.exec(str))) {
      pushRange(last, mm.index);
      const num = mm[1];
      if (song.macros[num] !== undefined) {
        const mo = macroOrigins.get(num);
        if (!mo || mo.length !== song.macros[num].length) return null;
        const sub = expandMacrosAtUseTracked(song.macros[num], mo, depth + 1);
        if (!sub) return null;
        out += sub.text;
        for (let k = 0; k < sub.origins.length; k++) outO.push(sub.origins[k]);
      }
      last = mm.index + mm[0].length;
    }
    pushRange(last, str.length);
    return { text: out, origins: outO };
  };

  // Line numbers are tracked so that (a) any hard error thrown while
  // handling a line carries its 1-based source line (err.line), in the
  // spirit of the genuine parser's getParseErrorLine(), and (b) soft
  // problems (unparsed lines, bad tone defs, undefined modules/groups)
  // land in diagnostics.lineIssues with their line numbers for the
  // editor UI. Neither changes what is compiled.
  let curLine = 0;
  // Absolute offset of each line's first character (v27 position
  // tracking; v28 also feeds compileChannel's same-line test for
  // tie spans, so it lives outside the try, next to curLine).
  // Boundaries mirror the rawLines split inside the try exactly.
  const lineStarts = [0];
  { const re = /\r\n|\r|\n/g; let mm; while ((mm = re.exec(text))) lineStarts.push(mm.index + mm[0].length); }
  try {
  // Line endings: the genuine parser (mmlparser.cpp) ends a line at
  // the CR / LF bytes and treats CRLF as ONE terminator (skipLine
  // consumes a second terminator byte). Split on CRLF | CR | LF so
  // lone-CR files parse the same way. A 0x85 byte is NOT a line
  // ending on either side: in the real song files it only appears as
  // the trail byte of a Shift_JIS kanji (file(1) misreports it as a
  // "NEL line terminator"), and after Shift_JIS decoding it never
  // surfaces as U+0085. See docs/WHITESPACE_AUDIT.md.
  const rawLines = text.split(/\r\n|\r|\n/);
  for (const rawLine of rawLines) {
    curLine++;
    const lineAbs = lineStarts[curLine - 1];
    let line = rawLine;
    // Genuine comment rule: in the streaming parser, ' and // both
    // start a comment that runs to the end of the line, at ANY
    // position (parse() / mmlParse() in mmlparser.cpp), whichever
    // comes first; a single '/' is the loop escape, never a comment.
    // The one exception kept here is the |" title line, whose text
    // is data (real titles contain apostrophes, e.g. VALKEN's
    // "We've gotta do it...").
    if (!line.trimStart().startsWith('|"')) {
      let cut = line.length;
      const ci = line.indexOf('//');
      if (ci >= 0) cut = Math.min(cut, ci);
      const qi = line.indexOf("'");
      if (qi >= 0) cut = Math.min(cut, qi);
      line = line.slice(0, cut);
    }
    const s = line.trim();
    // Absolute offset of s within the original text (v27): `line`
    // is a prefix of rawLine (comment cut only shortens the tail),
    // so only the leading whitespace trim shifts the start.
    const sAbs = lineAbs + (line.length - line.trimStart().length);
    if (!s) {
      // Blank / comment-only lines do NOT terminate a tone
      // definition: the genuine tone reader skips comment and blank
      // lines between parameter rows (getToneParamater's comment in
      // mmlparser.cpp). flushTone() is a no-op when nothing pends.
      // A pending @w collection likewise continues across them.
      if (!pendingTone) flushTone();
      continue;
    }
    if (pendingWave) {
      // @w value lines consist only of integers, commas and spaces
      // (negatives included). Anything else ends the collection
      // and is dispatched normally below.
      if (/^[-,\d\s]+$/.test(s)) {
        for (const tok of s.split(/[,\s]+/)) {
          if (!tok) continue;
          const v = parseInt(tok, 10);
          if (Number.isFinite(v)) pendingWave.values.push(Math.max(-128, Math.min(127, v)));
        }
        if (pendingWave.values.length >= 32) flushWave();
        continue;
      }
      flushWave();
    }

    let m;
    // A section/header line also closes any pending tone definition
    // (the genuine tone reader returns at the next construct); the
    // calls below are no-ops when nothing is pending.
    if ((m = s.match(/^\|"(.*)"\s*$/))) { flushTone(); song.title = m[1]; continue; }
    if ((m = s.match(/^\|M(\d+)\s*(\S+)\s*$/))) { flushTone();
      // Resolve the type token through MODULE_TYPES (the genuine
      // parser's full list): aliases land on their canonical chip so
      // every downstream dispatch (drivers, worklet cores, gain
      // identity) sees one name per chip; known-but-unimplemented
      // chips parse normally and are flagged at this line instead of
      // silently producing no sound.
      const modNo = +m[1], token = m[2].toUpperCase();
      const info = MODULE_TYPES[token];
      if (info) {
        song.modules[modNo] = info.canonical;
        song.moduleDefs[modNo] = { token, canonical: info.canonical, line: curLine, supported: !!info.driver };
        if (!info.driver) {
          const disp = token === info.canonical ? token : `${token}（${info.canonical}）`;
          song.diagnostics.lineIssues.push({ line: curLine, message: `モジュール M${modNo}（${disp}）は未対応のチップです。このモジュールのチャンネルは鳴りません` });
        } else if (token !== info.canonical) {
          song.diagnostics.notes.push(`M${modNo}: ${token} は ${info.canonical} の別名として読み込みました`);
        }
      } else {
        // A token the genuine parser rejects outright (hard error
        // there: 指定できないモジュールが設定されています). Keep the
        // raw token so the module's channels are counted as
        // unsupported downstream, and say so at the header line.
        song.modules[modNo] = token;
        song.moduleDefs[modNo] = { token, canonical: token, line: curLine, supported: false };
        song.diagnostics.lineIssues.push({ line: curLine, message: `モジュール M${modNo} の種別「${token}」は指定できません（純正ではエラーになります）。このモジュールのチャンネルは鳴りません` });
      }
      continue;
    }
    if ((m = s.match(/^\|G(\d+)\s+(.*)$/))) { flushTone();
      const targets = [];
      // genuine group definitions skip spaces around the ':' and the
      // channel-list commas (mmlparser.cpp setupParse 'G': skipSpace()
      // before every value and after every comma)
      for (const gm of m[2].matchAll(/M(\d+)\s*:\s*([\d,\s]+?)(?=\s*M\d+\s*:|\s*$)/g))
        for (const ch of gm[2].split(',')) targets.push({ module: +gm[1], ch: +ch });
      song.groups[+m[1]] = targets; continue;
    }
    if (s === '|V') { flushTone(); flags.volSwap = true; continue; }
    if (s === '|v') { flushTone(); flags.volSwap = false; continue; }
    // Genuine setup directives (mmlparser.cpp setupParse), v26:
    // |> / |< swap the octave-shift characters, |Q n the quantize
    // mode, |P n the pan mode, |TL the FM TL mode, |m the setup
    // channel masks. They are parser-global in the genuine parser
    // too (member fields set during setupParse), so applying the
    // final values to every channel matches for any file that puts
    // its setup block before the channel lines, as real songs do.
    if (s === '|>') { flushTone(); flags.octSwap = false; continue; }
    if (s === '|<') { flushTone(); flags.octSwap = true; continue; }
    if ((m = s.match(/^\|Q\s*(\d+)\s*$/))) { flushTone(); flags.qMode = Math.min(2, +m[1]); continue; }
    if ((m = s.match(/^\|P\s*(\d+)\s*$/))) { flushTone(); flags.panMode = Math.min(2, +m[1]); continue; }
    if (s === '|TL') { flushTone(); flags.tlMode = true; continue; }
    if (s === '|F') { flushTone(); diag('pipe:|F');
      song.diagnostics.lineIssues.push({ line: curLine, message: '|F（フレームモード）は未対応です。通常の tick として読みます' });
      continue; }
    if ((m = s.match(/^\|m\s+(.+)$/))) { flushTone(); pendingMasks.push(m[1].trim()); continue; }
    if (/^\|M\d/.test(s)) { flushTone();
      // Starts like a module definition but does not match the
      // |M<n> <type> form (e.g. trailing junk after the type token).
      song.diagnostics.lineIssues.push({ line: curLine, message: 'モジュール定義の形式が解釈できませんでした: ' + s.slice(0, 60) });
      continue;
    }
    if (s.startsWith('|')) { flushTone(); diag('pipe:' + s.slice(0, 4)); continue; }

    if ((m = s.match(/^@w\s*(\d+)\s*$/))) { flushTone(); flushWave(); pendingWave = { num: +m[1], values: [], line: curLine }; continue; }
    if ((m = s.match(/^@\s*(\d+)\s*$/))) { flushTone(); pendingTone = { num: +m[1], rows: [], line: curLine }; continue; }
    if (pendingTone && /^[\d\s]+$/.test(s)) {
      pendingTone.rows.push(s.split(/\s+/).map(Number));
      continue;
    }
    flushTone();

    if ((m = s.match(/^!(\d+)\s*(.*)$/))) { // redefinition replaces the body for SUBSEQUENT lines (point-of-use)
      const mbody = m[2] || '';
      song.macros[m[1]] = mbody;
      // v27: remember where the body lives in the source (it is the
      // tail of s) so notes expanded from it can point back at the
      // DEFINITION site — the only place the token physically is.
      macroOrigins.set(m[1], rangeOrigins(sAbs + (s.length - mbody.length), mbody.length));
      continue;
    }
    // genuine getPcmFileName() calls skipSpace() after the module
    // number, after each comma and after the PCM number, so
    // "P5, 1,o5c,,pcm\01-kick.wav" (space after a comma) is legal
    // there; the old regex required digits immediately after the
    // commas and dropped the whole line as "unparsed" (user report,
    // 2026-12-22). Fields 3/4 are [^,]* + trim, as before.
    if ((m = s.match(/^P(\d+)\s*,\s*(\d+)\s*,([^,]*),([^,]*),(.+)$/))) {
      const mod = +m[1], num = +m[2];
      // Filename-first variant (v34, R07/R08 real-data audit):
      // P<mod>,<no>,<file>,<n>,<bank> — the sample file sits in
      // the base slot and the bank is the LAST field. Genuine
      // mmldrv2 rejects such a line (getPcmBaseFreq consumes the
      // filename's first letter as a tone, then fails the comma
      // check and aborts the whole load), but files authored in
      // this layout are self-consistent — in the provided
      // YM2610 data the ADPCM-A channels reference exactly the
      // trailing-1 entries and the ADPCM-B channel the
      // trailing-0 ones — so the WEB player accepts the variant
      // as a compatibility extension: base defaults to o4c and
      // the trailing field is the bank. The middle numeric
      // field has no counterpart in the current genuine format
      // (the old HiRate field was removed and fixed to 1 in
      // sounddata.cpp) and is ignored. Detection is strict so
      // genuine lines can never fall into this branch: field 3
      // must NOT parse as a genuine base (empty / Hz digits /
      // o<oct><note> / bare tone) and must end in .wav/.mpd,
      // with fields 4 and 5 both numeric.
      {
        const f3 = m[3].trim(), f4 = m[4].trim(), f5 = m[5].trim();
        const genuineBase = f3 === '' || /^\d+$/.test(f3)
          || /^o\d+[a-g][+-]?$/i.test(f3) || /^[a-g][+-]?$/i.test(f3);
        if (!genuineBase && /\.(wav|mpd)$/i.test(f3) && /^\d+$/.test(f4) && /^\d+$/.test(f5)) {
          const file = f3.replace(/[¥\\]/g, '/').split('/').pop();
          const entry = { baseMidi: 60, file }; // no base field: o4c, as genuine's default
          Object.defineProperty(entry, 'bank', {
            value: parseInt(f5, 10), writable: true, enumerable: false, configurable: true,
          });
          (song.pcm[mod] ||= {})[num] = entry;
          song.diagnostics.notes.push(`P${mod},${num}: ファイル名先行形式（P<mod>,<no>,<file>,<n>,<bank>）として解釈しました（base=o4c、第4フィールドは無視、bank=${f5}）`);
          continue;
        }
      }
      let baseMidi = 60; // default o4c
      const b = m[3].trim();
      const bm = b.match(/^o(\d+)([a-g])([+-]?)$/i);
      if (bm) baseMidi = (+bm[1] + 1) * 12 + SEMI[bm[2].toLowerCase()] + (bm[3] === '+' ? 1 : bm[3] === '-' ? -1 : 0);
      else if (/^\d+$/.test(b)) baseMidi = parseInt(b, 10) / 64 + 24; // spec formula
      const file = m[5].trim().replace(/[¥\\]/g, '/').split('/').pop();
      // 4th field (m[4]): PCM_BANK (sounddata.cpp addPcmFile's
      // iBank). Dropped before v30; YM2610 routes bank 1 samples
      // to ADPCM-A and bank 0 to ADPCM-B, so it is kept now.
      // Drivers that don't route by bank ignore it. The bank is
      // attached NON-ENUMERABLY (same pattern as srcStart/srcEnd
      // above): compile-output JSON fingerprints and deep-equal
      // checks keep seeing the pre-v30 entry shape, while point
      // reads (pcm.bank) work normally at build time.
      const bankRaw = parseInt(m[4].trim(), 10);
      const entry = { baseMidi, file };
      Object.defineProperty(entry, 'bank', {
        value: Number.isFinite(bankRaw) ? bankRaw : 0,
        writable: true, enumerable: false, configurable: true,
      });
      (song.pcm[mod] ||= {})[num] = entry;
      continue;
    }
    if (/^import\s+/i.test(s)) { song.diagnostics.notes.push('import not resolved: ' + s); continue; }

    if ((m = s.match(/^([MG])\s*(\d+)\s*:\s*(\d+(?:\s*,\s*\d+)*)\s*(.*)$/))) {
      const body = expandMacrosAtUse(m[4] || ''); // point-of-use macro semantics (see above)
      // v27: the tracked twin expansion must reproduce `body`
      // exactly; if it cannot (or disagrees), this line simply
      // carries no positions — the compiled music is untouched.
      let bodyOrigins = null;
      {
        const rawBody = m[4] || '';
        const tracked = expandMacrosAtUseTracked(rawBody,
          rangeOrigins(sAbs + (s.length - rawBody.length), rawBody.length));
        if (tracked && tracked.text === body) bodyOrigins = tracked.origins;
      }
      let targets = [];
      if (m[1] === 'M') targets = m[3].split(',').map(ch => ({ module: +m[2], ch: +ch }));
      else {
        if (!song.groups[+m[2]]) groupRefs.push({ grp: +m[2], line: curLine });
        targets = (song.groups[+m[2]] || []).map(t => ({ ...t }));
      }
      for (const t of targets) {
        const key = t.module + ':' + t.ch;
        if (!chanData.has(key)) chanData.set(key, { module: t.module, ch: t.ch, parts: [] });
        chanData.get(key).parts.push({ text: body, line: curLine, origins: bodyOrigins });
      }
      continue;
    }
    song.diagnostics.notes.push('unparsed line: ' + s.slice(0, 60));
    song.diagnostics.lineIssues.push({ line: curLine, message: '解釈できない行です: ' + s.slice(0, 60) });
  }
  } catch (e) {
    if (e && typeof e === 'object' && e.line === undefined) e.line = curLine;
    throw e;
  }
  flushTone();
  song.flags = flags;
  // |m setup masks (genuine setupParse 'm'): "|m *" masks every
  // channel of every module; "|m <mod> <ch,ch,...>" masks the listed
  // channels of one module; a "!" before the list inverts it (mask
  // everything EXCEPT the listed channels); "|m <mod> *" masks the
  // whole module. The genuine parser resolves these against the
  // modules defined so far; here they resolve against the final
  // module table (lenient superset). Result: song.masks[mod] = array
  // of 1-based channel numbers masked from the start.
  {
    const masks = {};
    const chanCount = (mod) => {
      const info = MODULE_TYPES[(song.moduleDefs[mod]?.token || '')];
      return info ? info.channels : 0;
    };
    const allCh = (mod) => Array.from({ length: chanCount(mod) }, (_, i) => i + 1);
    for (const spec of pendingMasks) {
      if (spec === '*') { for (const mod of Object.keys(song.modules)) masks[mod] = allCh(+mod); continue; }
      const mm = spec.match(/^(\d+)\s*(.*)$/);
      if (!mm) continue;
      const mod = +mm[1];
      let rest = mm[2].trim();
      if (!chanCount(mod)) continue;
      if (rest === '*') { masks[mod] = allCh(mod); continue; }
      let invert = false;
      if (rest.startsWith('!')) { invert = true; rest = rest.slice(1).trim(); }
      const listed = rest.split(',').map(x => parseInt(x, 10)).filter(n => n >= 1 && n <= chanCount(mod));
      masks[mod] = invert ? allCh(mod).filter(c => !listed.includes(c)) : [...new Set([...(masks[mod] || []), ...listed])];
    }
    if (Object.keys(masks).length) song.masks = masks;
  }

  // ---- per-channel tokenize ----
  const tempoAt = new Map();
  const tempoEvents = []; // v34 R09: {tick, tempo, module, ch, seq}
  for (const r of groupRefs)
    if (!song.groups[r.grp])
      song.diagnostics.lineIssues.push({ line: r.line, message: `グループ G${r.grp} が |G で定義されていません` });
  for (const ch of chanData.values()) {
    const chip = song.modules[ch.module] || 'UNKNOWN';
    ch.firstLine = ch.parts.length ? ch.parts[0].line : null;
    if (!(ch.module in song.modules))
      song.diagnostics.lineIssues.push({ line: ch.firstLine, message: `モジュール M${ch.module} が |M で定義されていません（このチャンネルは鳴りません）` });
    // Channel type for the volume conversions that depend on it in
    // the genuine sequencer (FM channels convert v through VOL_TBL,
    // SSG/PCM channels through trunc(step*127/15) -- the drivers
    // recompute the non-FM value from the note's vStep, so the
    // compiler only needs the distinction for the relative-volume
    // derivation in compileChannel).
    const chanType = chip === 'YM2151' ? 'FM'
      : chip === 'YM2608' ? (ch.ch <= 6 ? 'FM' : ch.ch <= 9 ? 'SSG' : 'PCM')
      : chip === 'SSG' ? 'SSG'
      : (chip === 'SPW' || chip === 'SPPCM') ? 'PCM' : null;
    ch.maskedInit = !!((song.masks || {})[ch.module] || []).includes(ch.ch);
    // v34 R13: the module's LAST channel starts at iVolume 127
    // (the setCannnels addressing bug, see compileChannel).
    const isLastCh = ch.ch === (MODULE_TYPES[song.moduleDefs[ch.module]?.token]?.channels || -1);
    let evs;
    try {
      // v27: join the parts' origins in lockstep with their texts.
      // All-or-nothing per channel: one untracked part drops the
      // whole channel's positions (the music is unaffected either
      // way). macroOrigins is passed as the FINAL table, matching
      // the forward-reference expansion inside compileChannel.
      let joinedOrigins = null;
      if (ch.parts.length && ch.parts.every(p => p.origins)) {
        joinedOrigins = [];
        for (const p of ch.parts) joinedOrigins = joinedOrigins.concat(p.origins);
      }
      evs = compileChannel(ch.parts.map(p => p.text).join(''), song, diag, chanType, joinedOrigins, macroOrigins, lineStarts, isLastCh); // channel stream is continuous across lines (ties can cross line breaks)
    } catch (e) {
      // Token-level errors cannot be attributed to an exact line (the
      // stream is macro/loop-expanded), so use the channel's first
      // source line as the best available position.
      if (e && typeof e === 'object' && e.line === undefined) e.line = ch.firstLine;
      throw e;
    }
    for (const e of evs) if (e.type === 'tempo') tempoEvents.push({ tick: e.tick, tempo: e.tempo, module: ch.module, ch: ch.ch, seq: tempoEvents.length });
    ch.chip = chip;
    ch.events = evs.filter(e => e.type !== 'tempo');
    ch.totalTicks = evs.endTick ?? evs.reduce((mx, e) => Math.max(mx, e.tick + (e.dur || 0)), 0);
    ch.loopTick = evs.loopTick ?? null;
    song.channels.push(ch);
  }
  // v34 R09: ONE shared tempo. Within one drive() pass the
  // genuine sequencer walks channels in module-then-channel
  // order and a TEMPO command takes effect the moment it is
  // executed, so at equal ticks the LAST command in (module,
  // ch) order wins -- not the last in file order as before.
  // (Loop-body re-execution and the phase reset on a tempo
  // command remain unmodelled by the static map; see SPEC.)
  tempoEvents.sort((a, b) => a.tick - b.tick || a.module - b.module || a.ch - b.ch || a.seq - b.seq);
  for (const te of tempoEvents) tempoAt.set(te.tick, te.tempo);
  if (tempoAt.size) {
    song.tempoMap = [...tempoAt.entries()].sort((a, b) => a[0] - b[0]).map(([tick, tempo]) => [tick, tempo]);
    if (song.tempoMap[0][0] !== 0) song.tempoMap.unshift([0, song.tempoMap[0][1]]);
  }
  // mv (module volume, mmldrv2.txt): an mv event recorded in any channel
  // of a module applies to the WHOLE module from its tick onward. Apply
  // it here, once every channel is compiled, as a multiplier
  // (value/127, 127 = unity -- documented assumption; the manual gives
  // the range and the module-wide scope but no curve) on the note vols
  // of that module. Previously "mv100" was misparsed as the channel-mask
  // command followed by a stray "v100", corrupting the channel volume
  // (FM VOL audit, 2026-12-21). Neither test song uses mv.
  {
    const mvByModule = new Map();
    for (const ch of song.channels)
      for (const e of ch.events)
        if (e.type === 'moduleVol') {
          if (!mvByModule.has(ch.module)) mvByModule.set(ch.module, []);
          mvByModule.get(ch.module).push(e);
        }
    for (const [mod, evs] of mvByModule) {
      evs.sort((a, b) => a.tick - b.tick);
      song.diagnostics.notes.push(`module ${mod}: mv applied (${evs.length} event(s))`);
      for (const ch of song.channels) {
        if (ch.module !== mod) continue;
        for (const e of ch.events) {
          if (e.type !== 'note') continue;
          let f = 1;
          for (const mvEv of evs) { if (mvEv.tick <= e.tick) f = mvEv.value / 127; else break; }
          e.vol *= f;
          if (e.vol127 !== undefined) e.vol127 = Math.round(e.vol127 * f);
        }
      }
    }
  }
  song.totalTicks = song.channels.reduce((mx, c) => Math.max(mx, c.totalTicks), 0);
  song.channels.sort((a, b) => a.module - b.module || a.ch - b.ch);
  // v34 R29: module-number gaps. The genuine loader indexes
  // modules by position, so a gap (|M2 with no |M1) shifts every
  // later module onto the wrong definition (an out-of-bounds
  // hazard in the original, NOT reproduced). WEB policy: module
  // numbers always mean what they say; a gap is noted, never
  // silently renumbered.
  {
    const defined = Object.keys(song.modules).map(Number).sort((a, b) => a - b);
    if (defined.length && defined.some((m, idx) => m !== idx + 1))
      song.diagnostics.notes.push(`モジュール番号に欠番があります（M${defined.join(', M')}）。WEB版では番号どおりに扱います`);
  }
  // v34 R01: J fast-forward. The genuine header total counts
  // every J in every channel (macros included, since they are
  // inlined). At load, the sequencer runs drive() in a tight
  // loop with all key on/off, tone and volume output suppressed
  // until the counter drains; playback then starts from whatever
  // position each channel had reached. Simulate the executions
  // on the shared elapsed-tick axis (channels advance in
  // lockstep; loop-segment Js re-execute on every pass) and
  // record each channel's audible start: jumpStartTick (a local
  // tick in its looping stream) or jumpDone (it had already
  // ended). prepare.js turns these into worklet start offsets.
  {
    let totalJ = 0;
    for (const c of song.channels) for (const e of c.events) if (e.type === 'jump') totalJ++;
    if (totalJ > 0) {
      const execs = []; // [globalTick, module, ch]
      const looping = [];
      for (const c of song.channels) {
        const js = c.events.filter(e => e.type === 'jump');
        if (!js.length) continue;
        for (const j of js) execs.push([j.tick, c.module, c.ch]);
        if (c.loopTick !== null && c.loopTick !== undefined && c.totalTicks > c.loopTick
          && js.some(j => j.tick >= c.loopTick)) looping.push(c);
      }
      // Loop passes: generate round by round (ALL looping
      // channels together) until the smallest tick a future
      // round could still add exceeds the current total-th
      // execution -- only then is that execution final.
      execs.sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]);
      for (let round = 1; looping.length && round <= 100000; round++) {
        if (execs.length >= totalJ) {
          const cand = execs[totalJ - 1][0];
          const nextMin = Math.min(...looping.map(c =>
            c.totalTicks + round * (c.totalTicks - c.loopTick)
            + Math.min(...c.events.filter(j => j.type === 'jump' && j.tick >= c.loopTick).map(j => j.tick - c.loopTick))));
          if (nextMin > cand) break;
        }
        for (const c of looping)
          for (const j of c.events)
            if (j.type === 'jump' && j.tick >= c.loopTick)
              execs.push([c.totalTicks + (round - 1) * (c.totalTicks - c.loopTick) + (j.tick - c.loopTick), c.module, c.ch]);
        execs.sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]);
      }
      const tStar = execs[Math.min(totalJ, execs.length) - 1][0];
      song.jumpTicks = tStar;
      for (const c of song.channels) {
        if (tStar < c.totalTicks) c.jumpStartTick = tStar;
        else if (c.loopTick !== null && c.loopTick !== undefined && c.totalTicks > c.loopTick)
          c.jumpStartTick = c.loopTick + (tStar - c.totalTicks) % (c.totalTicks - c.loopTick);
        else c.jumpDone = true;
      }
    }
  }
  song.diagnostics.lineIssues.sort((a, b) => (a.line ?? 1e9) - (b.line ?? 1e9));
  return song;
}

function compileChannel(src, song, diag, chanType, srcOrigins = null, macroSrc = null, srcLineStarts = null, initVol127 = false) {
  const events = [];
  const flags = song.flags || {};
  const st = {
    tick: 0, oct: 4, len: 4, vol: 12, volScale: 15, q: 8, qTick: null,
    tone: null, detune: 0, transpose: 0, pan: 3, panLR: null,
    env: null, lfo: null, ef: null, loopTick: null, ended: false,
    // Player-side volume state (mmldrv.cpp playStart, lines 469-475):
    // channels start at iVolume 64 with iVol15 = -1 (the sentinel a
    // direct V command also leaves: "no v-step in effect"). iVol15
    // here is null for that sentinel; a v command stores the step.
    // VOL_TBL conversion of a step is the FM value of iVolume; SSG /
    // SPW drivers recompute their non-FM iVolume from vStep.
    iVol15: null, iVolume: 64,
    // v26 command state (docs/COMMAND_AUDIT.md): RV parse-time offset
    // for absolute v values, ONCE_Q (%n), tone move (T), arpeggio
    // (A/AC), auto-portamento (APL), envelope interval (ESP), and
    // the previous note's pitch for APL (null = no previous note,
    // which is also the state an APL command itself resets to).
    relVol: 0, onceQ: null, onceGate: null,
    toneMove: 0, arp: null, arpCount: 0, autoPol: null, prevMidi: null,
    spEnv: null,   // ES state {mode,typ,p1,p2,p3,p4} while a special envelope is active
    envOff: false, // ES turns the soft envelope off (bEnv = false) until the next E
    envInt: 20,
  };
  // v34 R13: the genuine SoundModule::setCannnels bug (soundmodule
  // .cpp 82-86) appends VOLUME 127 commands addressed to the
  // channel NUMBER equal to the channel COUNT, repeated count
  // times -- so a module's LAST channel (and only it) starts
  // playback at iVolume 127 (iVol15 = -1 sentinel) instead of
  // the runtime default 64 every other channel gets.
  if (initVol127) { st.iVolume = 127; st.vol = 127; st.volScale = 127; }
  // v27 position tracking: `o` is the origins array parallel to
  // the working string `s`. Each expansion stage runs its tracked
  // twin alongside; the twin's text must equal the untracked
  // result, otherwise the origins are dropped for this channel
  // (positions are best-effort metadata — the music never is).
  let o = srcOrigins;
  let s = expandLoops(src);
  if (o) { const r = expandLoopsTracked(src, o); if (r.text === s) o = r.origins; else o = null; }

  // macro expansion (textual, recursive)
  const expandMacros = (str, depth) => {
    if (depth > 16) return str;
    return str.replace(/!(\d+)/g, (whole, num) => {
      if (song.macros[num] === undefined) { diag('macro:undefined!' + num); return ''; }
      return expandMacros(song.macros[num], depth + 1);
    });
  };
  // Tracked twin of expandMacros: quiet (the untracked pass owns
  // the diagnostics) and null-returning when a macro in the chain
  // has no recorded origins.
  const expandMacrosTracked = (str, origins, depth) => {
    if (depth > 16) return { text: str, origins };
    const re = /!(\d+)/g;
    let out = '', last = 0, mm;
    const outO = [];
    const pushRange = (a, b) => { out += str.slice(a, b); for (let k = a; k < b; k++) outO.push(origins[k]); };
    while ((mm = re.exec(str))) {
      pushRange(last, mm.index);
      const num = mm[1];
      if (song.macros[num] !== undefined) {
        const mo = macroSrc ? macroSrc.get(num) : null;
        if (!mo || mo.length !== song.macros[num].length) return null;
        const sub = expandMacrosTracked(song.macros[num], mo, depth + 1);
        if (!sub) return null;
        out += sub.text;
        for (let k = 0; k < sub.origins.length; k++) outO.push(sub.origins[k]);
      }
      last = mm.index + mm[0].length;
    }
    pushRange(last, str.length);
    return { text: out, origins: outO };
  };
  {
    const expanded = expandMacros(s, 0);
    if (o) { const r = expandMacrosTracked(s, o, 0); if (r && r.text === expanded) o = r.origins; else o = null; }
    s = expanded;
  }
  // macros may contain [ ] loops of their own
  {
    const expanded = expandLoops(s);
    if (o) { const r = expandLoopsTracked(s, o); if (r.text === expanded) o = r.origins; else o = null; }
    s = expanded;
  }
  // The source span covered by working-string indices [a, b), or
  // null when none of them map back to the original text.
  // v28: the span is the token's own run in the original text —
  // origins advancing by exactly +1 per character. The parse range
  // of a note also covers whitespace the parser skipped inside /
  // after the token, and at an expansion seam (a loop pass
  // boundary, a part join) that whitespace's origins can belong
  // to a completely different source location: the last note
  // before a loop escape in PONR picked up trailing spaces whose
  // origins sat ~2,900 chars later, and its span stretched to
  // cover everything in between (a second strand of the user's
  // 「途中で追従がバグる」). A jump (or a synthetic -1) ends the
  // run: what follows is not part of this token.
  const spanOf = (a, b) => {
    if (!o) return null;
    let st0 = -1, en0 = -1;
    for (let k = a; k < b && k < o.length; k++) {
      if (o[k] < 0) { if (st0 >= 0) break; continue; }
      if (st0 < 0) { st0 = o[k]; en0 = o[k]; continue; }
      if (o[k] !== en0 + 1) break;
      en0 = o[k];
    }
    return st0 < 0 ? null : { start: st0, end: en0 + 1 };
  };
  // v28: do two absolute offsets sit on the same line of the
  // original text? A channel's parts are joined across the file's
  // section blocks, so a tie chain can continue on the channel's
  // next line many blocks later; a span stretched from the first
  // segment to that segment would cover every unrelated line in
  // between (exelica M3:3's tied c at tick 18392 spanned 4,116
  // chars / 59 lines, and the follow highlight lit them all —
  // the user's 「途中で追従がバグる」 report, 2026-12-26). Tie
  // extension below therefore stops at the end of the line the
  // chain started on. Without the line table, never extend.
  const lineIdxOf = (off) => {
    let lo = 0, hi = srcLineStarts.length - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (srcLineStarts[mid] <= off) lo = mid; else hi = mid - 1; }
    return lo;
  };
  const sameSrcLine = (a, b) => !!srcLineStarts && lineIdxOf(a) === lineIdxOf(b);

  let i = 0;
  const skipSp = () => { while (i < s.length && (s[i] === ' ' || s[i] === '\t')) i++; };
  const readNum = (signed = false) => {
    // The genuine parser calls skipSpace() before essentially every
    // value read (getValue/getLength call sites in mmlparser.cpp, and
    // getLength() itself starts with skipSpace()), so a space or tab
    // may precede any number: after a command letter, after a comma,
    // after '^', before a note length, ... Mirror that here instead
    // of requiring digits immediately (2026-12-22 whitespace audit;
    // see the P-definition fix in compileMML).
    skipSp();
    let j = i, out = '';
    if (signed && (s[j] === '+' || s[j] === '-')) {
      out += s[j++];
      // Genuine readers skipSpace() between the sign and the digits
      // too (the getValue call sites after a sign: D/N, L's third
      // parameter, ...), so "D- 5" reads as -5 there.
      while (j < s.length && (s[j] === ' ' || s[j] === '\t')) j++;
    }
    while (j < s.length && /[0-9]/.test(s[j])) out += s[j++];
    if (out === '' || out === '+' || out === '-') return null;
    i = j; return parseInt(out, 10);
  };
  // Genuine D / N (mmlparser.cpp): the '-' sign is only recognised
  // IMMEDIATELY after the command letter; spaces may follow the sign
  // ("D- 5" == -5) but not precede it, and '+' is not a sign at all.
  // "D -5" / "D+5" are hard errors there (getValue meets a
  // non-digit); here the value is simply not applied and the stray
  // sign is reported by the main loop as an unknown character --
  // the soft-diagnostic equivalent. Mirror the placement rule
  // exactly instead of using the generic signed readNum.
  const readStrictSigned = () => {
    let sign = 1;
    if (s[i] === '-') { sign = -1; i++; }
    const n = readNum(false);
    return n === null ? null : sign * n;
  };
  const readParams = () => { // comma-separated signed numbers; leading comma allowed (L1,300,...)
    const params = [];
    skipSp();
    if (s[i] === ',') i++;
    for (;;) {
      const n = readNum(true); // readNum skips spaces after the comma
      if (n === null) break;
      params.push(n);
      skipSp(); // genuine: skipSpace() before the ',' check
      if (s[i] === ',') { i++; continue; }
      break;
    }
    return params;
  };
  const skipParams = () => { readParams(); };

  const noteDuration = (first) => {
    // at i: optional length number, dots, then ^len extensions
    let total = 0;
    let num = readNum(false);
    let dots = 0; while (s[i] === '.') { dots++; i++; }
    total += lengthToTicks(num, dots, st.len);
    while (s[i] === '^') {
      i++;
      num = readNum(false); dots = 0;
      while (s[i] === '.') { dots++; i++; }
      total += lengthToTicks(num, dots, st.len);
    }
    return total;
  };

  // Gate time per the original player (mmldrv.cpp drive(), TONE
  // case): with a pending ONCE_Q the gate IS the once value (the
  // caller has already replaced the length with it too); in QTICK
  // mode (Q command, or q under |Q1/|Q2) the gate is len-qTick,
  // floored at 1 -- but only while qTick > 0: Q0 leaves iQ = 8 in
  // effect, so the gate falls back to the Q formula (dur/8)*8. In
  // Q mode the gate is (len/8)*Q with the INTEGER division by 8
  // done FIRST (so an l32 note at q6 gates 18, not 24*6/8=18; the
  // difference bites at lengths not divisible by 8).
  const gateOf = (durTicks) => {
    if (st.onceGate !== null) return st.onceGate;
    if (st.qTick !== null && st.qTick > 0) return durTicks > st.qTick ? durTicks - st.qTick : 1;
    return Math.floor(durTicks / 8) * Math.min(8, Math.max(0, st.q));
  };

  const emitNote = (midiFloat, durTicks, opts = {}) => {
    const gate = gateOf(durTicks);
    const ev = {
      type: 'note', tick: st.tick, dur: durTicks, gate,
      midi: midiFloat, tone: st.tone, vol: st.vol / st.volScale,
      vol127: st.iVolume,
      vStep: st.iVol15, // v-command step (null when a direct V value is in effect); SSG/SPW use the non-FM conversion of this
      pan: st.pan, panLR: st.panLR ? [...st.panLR] : null,
      detune: st.detune, env: st.env ? [...st.env] : null,
      lfo: st.lfo ? { ...st.lfo } : null,
      glideFrom: opts.glideFrom ?? null,
      glideTicks: opts.glideTicks ?? null,
      glideDelayTicks: opts.glideDelayTicks ?? null,
    };
    // v26 per-note process state (docs/COMMAND_AUDIT.md): attached
    // ONLY while the corresponding command state is active, so the
    // event streams of songs that never use these commands stay
    // byte-identical. The drivers expand them into per-tick pitch /
    // volume writes; glide events keep priority over APL/move in
    // the genuine sequencer's tick block, which the drivers mirror.
    if (st.toneMove) ev.move = st.toneMove;
    if (st.arp) ev.arp = { step: st.arp.step, offsets: [...st.arp.offsets], count: st.arpCount };
    if (st.autoPol && st.prevMidi !== null && st.prevMidi !== midiFloat && (opts.glideFrom === null || opts.glideFrom === undefined))
      ev.apl = { mode: st.autoPol.mode, tick: st.autoPol.tick, from: st.prevMidi };
    if (st.envInt !== 20) ev.envInt = st.envInt;
    if (st.spEnv) ev.spEnv = st.spEnv;
    if (st.envOff) ev.env = null;
    // v27: source span (non-enumerable; see setSrcPos) for the
    // editor's play-along highlight.
    if (opts.srcStart !== undefined && opts.srcStart !== null) setSrcPos(ev, opts.srcStart, opts.srcEnd);
    events.push(ev);
    st.prevMidi = midiFloat;
  };

  let pendingTie = null; // {midi, dur, gate...} accumulated by &
  const flushTie = () => { if (pendingTie) { events.push(pendingTie); pendingTie = null; } };

  while (i < s.length && !st.ended) {
    const c = s[i];
    if (/\s/.test(c)) { i++; continue; }
    if (c === '¥' || c === '\\') { st.loopTick = st.tick; i++; continue; }
    if (c === '/') { i++; continue; } // stray escape outside loop (already handled in expansion)
    if (c === '[' || c === ']' || c === ':') { i++; continue; } // ':' = chord separator (MIDI-only in this dialect; notes here are single)

    if ('abcdefg'.includes(c) || c === 'r') {
      const noteIdx = i; // v27: span starts at the note letter
      i++;
      // Genuine getTone(): skipSpace() between the note name and the
      // accidental, so "c +4" is legal there (and now here).
      skipSp();
      let acc = 0;
      if (s[i] === '+' || s[i] === '#') { acc = 1; i++; } else if (s[i] === '-') { acc = -1; i++; }
      // Genuine getLength(): skipSpace() before the '%' / digits.
      skipSp();
      let pct = null;
      if (s[i] === '%') { i++; pct = readNum(false); }
      let dur;
      if (pct !== null) { while (s[i] === '.') i++; dur = pct; } // source getLength: dots after a % length are ignored (not dotted)
      else dur = noteDuration();
      // v27: the head token ends here (letter + accidental + length,
      // ^ extensions included via noteDuration). Chord extras after
      // ':' are separate tones that never sound on the supported
      // chips, so they stay outside the span.
      const noteSpan = spanOf(noteIdx, i);
      const isRest = c === 'r';
      // Chord (genuine mmlParse note case): after the head tone,
      // each ':' introduces another tone with its own octave-shift
      // run and length (max 6 tones total). Only the head sounds
      // on the supported chips -- setChord is overridden solely by
      // the MIDI driver and is a no-op in the base class every FM /
      // SSG / PCM driver inherits -- and only the head's length
      // advances the channel, so the extra tones are parsed in
      // full and discarded. (Before v26 the ':' was skipped and
      // the extra tones played sequentially: HYDDRA M3:5's
      // "<a2:>c2" gained a spurious c2.)
      if (!isRest) {
        skipSp();
        let extra = 0;
        while (s[i] === ':') {
          i++; extra++;
          skipSp();
          while (s[i] === '>' || s[i] === '<') i++; // per-tone octave offsets; the channel octave does not move
          skipSp();
          if (!'abcdefg'.includes(s[i])) break;
          i++; skipSp();
          if (s[i] === '+' || s[i] === '#') i++; else if (s[i] === '-') i++;
          skipSp();
          if (s[i] === '%') { i++; readNum(false); while (s[i] === '.') i++; }
          else noteDuration();
          skipSp();
          // Beyond the 6th tone the genuine parser errors out
          // ("chords are up to 6 tones"); WEB keeps parsing the
          // extra tones in full but discards them silently apart
          // from this diagnostic, so they never sound as notes.
          if (extra > 5) diag('chord:>6');
        }
      }
      // Genuine tests the tie '&' after a skipSpace() past the
      // length, so "c4 &c4" ties.
      skipSp();
      const tied = s[i] === '&';
      // ONCE_Q (genuine mmldrv.cpp TONE / TONE_REP cases, v34 R11):
      // - a REP segment (this tone is followed by '&', so the
      //   parser emitted TONE_REP): a pending %n replaces the
      //   segment LENGTH but is NOT consumed -- it stays pending
      //   and applies again to the final TONE segment.
      // - a TONE: %n applies (length AND gate replaced, then
      //   consumed) ONLY when iQTick == 0. While a Q/q tick gate
      //   is in effect the pending %n is neither applied nor
      //   consumed (it survives until the gate mode changes).
      // Rests never consume it. gateOf() reads st.onceGate while
      // this note is emitted / tie-merged; it is cleared at the
      // end of the branch.
      if (!isRest && st.onceQ !== null && (tied || !(st.qTick > 0))) {
        dur = st.onceQ; st.onceGate = st.onceQ;
        if (!tied) st.onceQ = null;
      }
      if (!isRest) {
        const midi = (st.oct + 1) * 12 + SEMI[c] + acc + st.transpose;
        if (pendingTie && pendingTie.midi === midi) {
          // v36: stream commands BETWEEN tie segments (v/V/p/pLR)
          // execute at the segment boundary in the genuine
          // sequencer: the parser emits each segment as its own
          // TONE_REP and the commands in stream order, and
          // mmldrv.cpp reaches them when the previous segment's
          // time has elapsed, calling setVolume / changePan on the
          // SOUNDING note. The merge must not swallow them (ys2_02's
          // SSG pickups "v12 e64& v9 e4.." lost the v9 and sounded
          // a full envelope step too loud for a second): record the
          // changed state as a step at the segment's start offset;
          // the drivers replay it as the same mid-note writes the
          // genuine driver makes (SSG volume register / envelope
          // level reference, FM carrier TLs and pan register, SPW
          // voice gain). A step is recorded only when the state
          // actually changed since the head segment (or the
          // previous step), so songs whose ties carry no state
          // changes compile byte-identically to before.
          {
            const base = pendingTie.stateSteps && pendingTie.stateSteps.length
              ? pendingTie.stateSteps[pendingTie.stateSteps.length - 1] : pendingTie;
            if (st.iVolume !== base.vol127
              || (st.iVol15 ?? null) !== (base.vStep ?? null)
              || st.pan !== base.pan
              || JSON.stringify(st.panLR ?? null) !== JSON.stringify(base.panLR ?? null)) {
              (pendingTie.stateSteps ||= []).push({
                dt: pendingTie.dur, vol127: st.iVolume, vStep: st.iVol15,
                pan: st.pan, panLR: st.panLR ? [...st.panLR] : null,
              });
            }
          }
          // Tie rule of the original player (mmldrv.cpp): every tied
          // segment except the last is sent as TONE_REP (gate =
          // infinite, i.e. it sounds for its FULL length); only the
          // final segment carries a gate, computed from its own
          // length. The merged gate is therefore
          //   sum(previous segment lengths) + gateOf(last segment)
          // NOT the sum of per-segment gates (at q<8 the old sum
          // shortened tied notes: q6 48+48 gave 72 instead of 84).
          pendingTie.gate = pendingTie.dur + gateOf(dur);
          pendingTie.dur += dur;
          // v27: the merged event's span grows to cover this final
          // segment too (its start stays at the first segment).
          // v28: only while the segment stays on the SAME source
          // line as the span so far — a chain that crosses into
          // the channel's next section line keeps the span it had
          // (see sameSrcLine above; cross-line chains produced
          // multi-thousand-char highlight ranges in real songs).
          if (noteSpan && pendingTie.srcStart !== undefined
            && sameSrcLine(pendingTie.srcEnd - 1, noteSpan.start)
            && sameSrcLine(pendingTie.srcEnd - 1, noteSpan.end - 1))
            pendingTie.srcEnd = noteSpan.end;
          if (!tied) flushTie();
        } else {
          flushTie();
          emitNote(midi, dur, noteSpan ? { srcStart: noteSpan.start, srcEnd: noteSpan.end } : {});
          const ev = events[events.length - 1];
          if (tied) { events.pop(); pendingTie = ev; }
        }
      } else {
        flushTie();
      }
      if (tied) i++; // consume '&'
      st.onceGate = null;
      st.tick += dur;
      continue;
    }

    if (c === '{') { // portamento {o4c4 o5c}
      const j = s.indexOf('}', i);
      if (j < 0) { i++; continue; }
      // v27: the whole { } group is one TONE token — its span is
      // the group, '{' through '}'.
      const braceSpan = spanOf(i, j + 1);
      const inner = s.slice(i + 1, j);
      i = j + 1;
      // parse inner notes with a mini state machine
      const saved = { oct: st.oct, len: st.len };
      let notes = [], k = 0, curOct = st.oct;
      const skipSpIn = () => { while (k < inner.length && (inner[k] === ' ' || inner[k] === '\t')) k++; };
      while (k < inner.length) {
        const cc = inner[k];
        if (cc === 'o') { k++; skipSpIn(); let n = ''; while (k < inner.length && /[0-9]/.test(inner[k])) n += inner[k++]; if (n) curOct = +n; continue; }
        if (cc === '>') { curOct += flags.octSwap ? -1 : 1; k++; continue; }
        if (cc === '<') { curOct += flags.octSwap ? 1 : -1; k++; continue; }
        if ('abcdefg'.includes(cc)) {
          k++; skipSpIn(); let acc = 0; // genuine getTone(): skipSpace before the accidental
          if (inner[k] === '+' || inner[k] === '#') { acc = 1; k++; } else if (inner[k] === '-') { acc = -1; k++; }
          skipSpIn(); // genuine getLength(): skipSpace before the length
          let num = ''; while (k < inner.length && /[0-9]/.test(inner[k])) num += inner[k++];
          let dots = 0; while (inner[k] === '.') { dots++; k++; }
          let dur = lengthToTicks(num ? +num : null, dots, saved.len);
          skipSpIn(); // the in-brace '&' extension is also tested past a skipSpace
          if (inner[k] === '&') { k++; skipSpIn(); let n2 = ''; while (k < inner.length && /[0-9]/.test(inner[k])) n2 += inner[k++]; dur += lengthToTicks(n2 ? +n2 : null, 0, saved.len); }
          notes.push({ midi: (curOct + 1) * 12 + SEMI[cc] + acc + st.transpose, dur });
          continue;
        }
        k++;
      }
      // PERSIST (original driver + fmgenmodule behaviour): octave
      // changes made inside { } stay in the channel state after the
      // brace closes, so the idiom {g4<g}> nets to zero (the '<' inside
      // and the '>' outside cancel). Previously curOct was discarded
      // here while the outside '>' still counted, accumulating +1
      // octave per idiom (HYDDRA bass +48 semitones, lead +108;
      // docs/HYDDRA_COMPARE.md section 2). Verified against the
      // independent parser tools/indep_parse.py (persist mode).
      st.oct = curOct;
      if (notes.length) {
        // The { } group's total duration is the START note's length
        // ONLY (including its in-brace & extensions). The manual's
        // syntax {[octave][start pitch][length][octave][end pitch]}
        // gives the end pitch NO length of its own: the transition
        // spans the start length, and the target pitch is then held
        // by the note that follows the brace (usually tied in with &,
        // e.g. {g16b}&b16 = 48 + 48 = 96 ticks, NOT 48 + default96 +
        // 48 = 192). The previous code summed every in-brace note
        // with the target priced at the default length, over-counting
        // every glide group by one default length (96 ticks at l8):
        // VALKEN section-boundary arithmetic across all channels
        // (tempo-marker measurement, 2026-12-21) showed the bass
        // +384 ticks late at [A] (4 glide groups in the intro macros),
        // +576 at [C] (2 more in [B]'s !124), and the melody +192 at
        // [B], while glide-free channels agreed exactly on
        // 6144 / 16128 / 22272. The pitch transition still spans the
        // start note's length (glideTicks = notes[0].dur), as verified
        // against the reference recording (bass {g16b}&b16 reaches the
        // target in ~48 ticks; melody {f4>f}&f4&f8 in ~192).
        let total = notes[0].dur;
        // ONCE_Q for the { } group (one TONE_POL / TONE_POL_REP
        // token), v34 R11: the same TONE / TONE_REP distinction as
        // plain notes applies, decided by the tie-OUT '&' after
        // the closing brace (peeked here; consumed further below).
        // POL_REP (tie-out): the length is replaced but the %n is
        // NOT consumed. POL: applies (and is consumed) only when
        // iQTick == 0; the slide spans the replaced length.
        let bk = i; while (s[bk] === ' ' || s[bk] === '\t') bk++;
        const braceTieOut = s[bk] === '&';
        if (st.onceQ !== null && (braceTieOut || !(st.qTick > 0))) {
          total = st.onceQ; st.onceGate = st.onceQ;
          if (!braceTieOut) st.onceQ = null;
        }
        // Tie-in (X&{...}): in the original driver the tied-in note
        // is TONE_REP -- it SOUNDS at the group's start pitch for
        // its full length (gate infinite, no key-off), and the
        // group (TONE_POL / TONE_POL_REP) then slides WITHOUT
        // re-keying. When the tied-in note's pitch equals the
        // group's start pitch (the only form used in the test
        // songs), merge it into the glide event as a pre-slide
        // hold (glideDelayTicks): one event, tick = the tied
        // note's tick, slide delayed by its length, gate per the
        // tie rule (previous segments full + gate of last segment).
        // The pre-2026-12-22 code left the tied-in note sitting in
        // pendingTie while the tie-out assignment below
        // (pendingTie = events.pop()) overwrote it, so with BOTH
        // ties (X&{...}&Y -- HYDDRA M4:1,2 "b8&{b8g} &g1") the
        // tied-in note VANISHED: 96 ticks of release tail, then a
        // fresh attack straight into the slide. That is the
        // "pitch bend around 1:20 is wrong" the user reported
        // (the b8 hold at the start pitch is audible in the
        // genuine capture and on YouTube; ours had a gap).
        // With tie-in only (X&{...}) the old code still emitted
        // the note separately, adding a spurious re-attack at the
        // group start; the merge removes that too. A tied-in note
        // at a DIFFERENT pitch (unused in the test songs) keeps
        // the old separate-event behaviour via flushTie().
        if (pendingTie && pendingTie.midi === notes[0].midi && pendingTie.glideFrom == null) {
          const pre = pendingTie;
          emitNote(notes[notes.length - 1].midi, pre.dur + total,
            { glideFrom: notes[0].midi, glideTicks: total, glideDelayTicks: pre.dur,
              ...(braceSpan ? { srcStart: braceSpan.start, srcEnd: braceSpan.end } : {}) });
          const ev = events[events.length - 1];
          ev.tick = pre.tick;
          ev.gate = pre.dur + gateOf(total);
          pendingTie = null;
        } else {
          flushTie();
          emitNote(notes[notes.length - 1].midi, total,
            { glideFrom: notes[0].midi, glideTicks: total,
              ...(braceSpan ? { srcStart: braceSpan.start, srcEnd: braceSpan.end } : {}) });
        }
        let k = i; while (s[k] === ' ' || s[k] === '\t') k++;
        if (s[k] === '&') { pendingTie = events.pop(); pendingTie.tieOut = true; i = k + 1; } // {..} &note tie (space allowed): the original parser decides TONE_POL_REP by this '&' alone, even if the tie target turns out to be a rest or another {} group; drivers read ev.tieOut (see glideSteps in drivers/ym2151.js)
        st.onceGate = null;
        st.tick += total;
      }
      continue;
    }

    if (c === 't') { // tempo, decimals included (genuine parser:
      // value x100; the fraction is read as an integer and scaled
      // by 10 when < 10, so t120.05 means 120.50 there -- kept)
      i++; const n = readNum(false);
      if (n !== null) {
        let tempo = n;
        skipSp();
        if (s[i] === '.') {
          i++; const frac = readNum(false);
          if (frac !== null) tempo = (n * 100 + (frac < 10 ? frac * 10 : frac)) / 100;
        }
        // v34 R30: a tempo of 0 would freeze the genuine
        // sequencer (m_dTemp = 0 stops drive() advancing -- a
        // genuine hang, not reproduced); WEB ignores it with a
        // diagnostic and keeps the previous tempo.
        if (tempo > 0) events.push({ type: 'tempo', tick: st.tick, tempo });
        else diag('tempo:<=0');
      }
      continue;
    }
    if (c === 'l') { i++; const n = readNum(false); if (n) st.len = n; continue; }
    if (c === 'o') { i++; const n = readNum(false); if (n !== null) st.oct = n; continue; }
    if (c === '>') { st.oct += flags.octSwap ? -1 : 1; i++; continue; }
    if (c === '<') { st.oct += flags.octSwap ? 1 : -1; i++; continue; }
    if (c === 'q') { // quantize: |Q mode decides what q means
      // (genuine parser): mode 0 -> CMD_Q (iQ, clears iQTick);
      // mode 1 -> QTICK = n*6; mode 2 -> QTICK = n*8 (and iQ = 8).
      i++; const n = readNum(false);
      if (n !== null) {
        if (flags.qMode === 1) { st.qTick = n * 6; st.q = 8; }
        else if (flags.qMode === 2) { st.qTick = n * 8; st.q = 8; }
        else { st.q = n; st.qTick = null; }
      }
      continue;
    }
    if (c === 'Q') { i++; const n = readNum(false); if (n !== null) { st.qTick = n; st.q = 8; } continue; }
    if (c === '%') { // ONCE_Q: consumed by the next tone (see the
      // note branch). The genuine parser range-checks 1..768 and
      // errors outside it; WEB ignores out-of-range values with a
      // diagnostic instead (v34 R30, safe-side validation).
      i++; const n = readNum(false);
      if (n !== null) { if (n >= 1 && n <= 768) st.onceQ = n; else diag('onceq:range'); }
      continue;
    }
    if (c === 'v' || c === 'V') {
      const isV = c === 'V'; i++;
      skipSp(); // genuine: skipSpace() between the letter and the +/-
      // Velocity (Vl): checked before the value in BOTH genuine
      // volume branches; a MIDI-only command, no-op on the
      // supported chips (and it must not fall into the 'l' branch).
      if (s[i] === 'l') { i++; readNum(false); diag('velocity'); continue; }
      const rel = (s[i] === '+' || s[i] === '-') ? s[i] : null;
      if (rel) i++; // genuine: the sign is consumed before the value
      const n = readNum(false);
      // Spec (mmldrv2.txt): default is V=0..127, v=0..15. The |V header
      // swaps the ranges (v=0..127, V=0..15); |v restores the default.
      // song.flags.volSwap carries the |V state. (FM VOL audit,
      // 2026-12-21: previously the flag was recorded but never applied,
      // so a |V song would have had every volume mis-scaled.)
      const scale = (isV !== !!flags.volSwap) ? 127 : 15;
      if (n !== null) {
        // Mirror the player's volume state (mmldrv.cpp drive()),
        // v26-exact (docs/COMMAND_AUDIT.md):
        if (rel) {
          // RELATIVE_VOLUME: the 127-scale letter adjusts iVolume
          // and clears the step (iVol15 = -1); the 15-scale letter
          // adjusts the step, deriving it from iVolume first when
          // no step is in effect. FM channels derive the NEAREST
          // VOL_TBL entry and the genuine code then uses that
          // entry's VALUE as the step (a bug -- any mid-range
          // volume slams the step against the 15 clamp), non-FM
          // channels derive trunc(iVolume*15/127). Both as written.
          if (scale === 127) {
            st.iVolume = Math.max(0, Math.min(127, st.iVolume + (rel === '+' ? n : -n)));
            st.iVol15 = null; st.vol = st.iVolume; st.volScale = 127;
          } else {
            let step = st.iVol15;
            if (step === null || step === undefined) {
              if (chanType === 'FM') {
                let best = 0, bd = Infinity;
                for (let k = 0; k < 16; k++) { const d = Math.abs(st.iVolume - VOL_TBL[k]); if (d < bd) { bd = d; best = k; } }
                step = VOL_TBL[best]; // genuine bug kept: the VALUE, not the index
              } else step = Math.trunc(st.iVolume * 15 / 127);
            }
            step = Math.max(0, Math.min(15, step + (rel === '+' ? n : -n)));
            st.iVol15 = step; st.iVolume = VOL_TBL[step]; st.vol = step; st.volScale = 15;
          }
        } else if (scale === 15) {
          // VOLUME15: the RV offset (kept per channel by the
          // genuine parser's SoundModule) is added to every
          // absolute v value. iVolume takes the FM table value
          // here; SSG/SPW drivers recompute theirs from vStep.
          const step = Math.max(0, Math.min(15, n + st.relVol));
          st.iVol15 = step; st.iVolume = VOL_TBL[step]; st.vol = step; st.volScale = 15;
        } else {
          // VOLUME: iVolume = value; iVol15 = -1 (null here).
          st.iVolume = Math.max(0, Math.min(127, n));
          st.iVol15 = null; st.vol = st.iVolume; st.volScale = 127;
        }
      }
      continue;
    }
    if (c === '@') {
      i++;
      skipSp(); // genuine: skipSpace() after '@' before 'P' / the number
      if (s[i] === 'w' || s[i] === 'P') { const kind = s[i]; i++; readNum(false); diag('@' + kind); continue; }
      const n = readNum(false);
      if (n !== null) {
        st.tone = n;
        // @n,bank: the bank is parsed by the genuine parser and
        // handed to changeBank, which none of the supported chip
        // drivers use; consume and ignore it.
        skipSp();
        if (s[i] === ',') { i++; readNum(false); }
      }
      continue;
    }
    if (c === 'p') {
      i++; const params = readParams();
      if (params.length >= 2) { st.panLR = [params[0], params[1]]; st.pan = 3; }
      else if (params.length === 1) {
        // |P1 / |P2 (mucom88-compatible pan modes): the single
        // value's L/R are swapped (1<->2, 3 stays center).
        let pv = params[0];
        if (flags.panMode >= 1) { if (pv === 1) pv = 2; else if (pv === 2) pv = 1; }
        st.pan = pv; st.panLR = null;
      }
      continue;
    }
    if (c === 'D') { i++; const n = readStrictSigned(); if (n !== null) st.detune = n; continue; }
    if (c === 'N') { i++; const n = readStrictSigned(); if (n !== null) st.transpose = n; continue; }
    if (c === 'E') {
      i++;
      if (s[i] === 'S') {
        i++;
        if (s[i] === 'P') { // ESPn: envelope interval (ENV_SPD, 1..255)
          i++; const n = readNum(false);
          if (n !== null) st.envInt = Math.max(1, Math.min(255, n));
          continue;
        }
        // ES mode,type,param1,param2,param3,param4 (SP_ENV): the
        // event is consumed by the YM2608 SSG driver (hardware
        // envelope modes 1/3; mode 2 drum synthesis implemented
        // in v34 R19). The sequencer also derives the tone-move
        // state from ES: mode2/type0 sets iToneMove = -param3,
        // every other ES clears it (mmldrv.cpp SP_ENV case).
        const params = readParams();
        const mode = params[0] ?? 0, typ = params[1] ?? 0;
        events.push({ type: 'spEnv', tick: st.tick, mode, typ, p1: params[2] ?? 0, p2: params[3] ?? 0, p3: params[4] ?? 0, p4: params[5] ?? 0 });
        st.toneMove = (mode === 2 && typ === 0) ? -(params[4] ?? 0) : 0;
        st.spEnv = mode > 0 ? { mode, typ, p1: params[2] ?? 0, p2: params[3] ?? 0, p3: params[4] ?? 0, p4: params[5] ?? 0 } : null;
        st.envOff = true; // SP_ENV clears bEnv in the genuine sequencer
        continue;
      }
      if (s[i] === 'G') { // EG s1,s2,s3,s4: SSG-EG (YM2608 FM channels)
        i++; const params = readParams();
        events.push({ type: 'ssgEg', tick: st.tick, values: [params[0] ?? 0, params[1] ?? 0, params[2] ?? 0, params[3] ?? 0] });
        continue;
      }
      if (s[i] === 'X') { // EX: MIDI exclusive -- a no-op on the
        // supported chips; consume the hex byte list so its bytes
        // are not misread as notes/commands.
        i++;
        for (;;) {
          skipSp();
          let j = i;
          while (j < s.length && /[0-9a-fA-Fx]/.test(s[j])) j++;
          if (j === i) break;
          i = j; skipSp();
          if (s[i] === ',') { i++; continue; }
          break;
        }
        diag('EX');
        continue;
      }
      if (s[i] === 'F') { // EFn1,n2,n3,n4: SPW reverb/echo (mmldrv2.txt; applied in spw-fx.js)
        i++; const params = readParams();
        const ef = {
          reverb: params[0] ?? 0, pattern: params[1] ?? 0,
          echo: params[2] ?? 0, echoTime: params[3] ?? 0,
        };
        st.ef = ef;
        events.push({ type: 'ef', tick: st.tick, ...ef });
        continue;
      }
      const params = readParams();
      // E command parameter conversion -- MATCH THE GENUINE MMLDRV
      // END-TO-END, not the text labels: the genuine compiler
      // (mmlparser.cpp) emits the five written values in text order
      // AR,DR,SL,SR,RR, but the genuine sequencer (mmldrv.cpp,
      // MMLDRV_CMD_ENV) reads the stream back as iAR,iDR,iSR,iRR,iSL
      // and hands THAT struct to the chip drivers. So in the real
      // driver the 3rd written value drives SR, the 4th drives RR
      // and the 5th drives SL. Our env array layout is the DRIVER's
      // [AR,DR,SL,SR,RR] (see SSGCore/SsgEnvMachine/spw-env), so the
      // values are permuted here, at the exact point corresponding
      // to the sequencer's read: [AR,DR,SL,SR,RR] :=
      // [w0, w1, w4, w2, w3]. Verified against the genuine capture:
      // with this conversion the ssgEnv write sequence reproduces
      // softref/events/hyddra_fm.bin exactly (docs/SSG_AUDIT.md SSG
      // envelope audit, 2026-12-22); the previous text-order reading
      // (a SRC_TRUTH-era "fix" that only consulted the parser) made
      // HYDDRA's SR 4x too fast and its RR 0 (frozen) instead of 4.
      if (params.length >= 5) { st.env = [params[0], params[1], params[4], params[2], params[3]]; st.envOff = false; }
      continue;
    }
    if (c === 'L') { i++; const type = readNum(false); const params = readParams(); st.lfo = { type: type ?? 0, params }; continue; }
    if (c === 'F') { st.ended = true; i++; continue; }
    if (c === 'J') { // JUMP (v34 R01): the genuine header counts
      // EVERY J in every channel; at load the sequencer fast-
      // forwards (all key on/off, tone and volume changes
      // suppressed, positions advancing) until the counter drains.
      // Record the event; compileMML's post-pass computes each
      // channel's audible start position from the total count.
      // (It is NOT a loop point -- that is ¥.)
      i++; events.push({ type: 'jump', tick: st.tick }); continue;
    }
    if (c === 'T') { // T[-]n: constant tone move per tick (MOVE),
      // in 1/64 semitones, |n| < 256 in the genuine parser. Must
      // not be confused with the lowercase 't' tempo command.
      i++; const n = readStrictSigned();
      if (n !== null) st.toneMove = Math.max(-255, Math.min(255, n));
      continue;
    }
    if (c === 'C') { // CC: MIDI control change -- no-op on the
      // supported chips; consume its two values.
      if (s[i + 1] === 'C') { i += 2; skipParams(); diag('CC'); continue; }
      diag('unknown:C'); i++; continue;
    }
    if (c === 'w') { i++; const n = readNum(false); events.push({ type: 'reg', tick: st.tick, kind: 'noisePeriod', value: n ?? 0 }); continue; }
    if (c === 'P') { i++; const n = readNum(false); events.push({ type: 'reg', tick: st.tick, kind: 'ssgMixer', value: n ?? 0 }); continue; }
    if (c === 'y') { // y<addr>,<data> raw write, or yXX,slot,data
      i++;
      const YXX = { DM: 0, TL: 1, KA: 2, DR: 3, SR: 4, SL: 5, SE: 6 };
      const two = s.slice(i, i + 2);
      if (Object.prototype.hasOwnProperty.call(YXX, two)) {
        i += 2;
        skipSp();
        if (s[i] === ',') {
          i++; const slot = readNum(false);
          skipSp();
          if (s[i] === ',') { i++; const d = readNum(false); events.push({ type: 'yxx', tick: st.tick, ytype: YXX[two], slot: (slot ?? 1) - 1, value: d ?? 0 }); continue; }
        }
        diag('yXX'); continue;
      }
      const a = readNum(false);
      skipSp(); // genuine: skipSpace() before the ',' check
      if (s[i] === ',') { i++; const d = readNum(false); events.push({ type: 'reg', tick: st.tick, kind: 'raw', addr: a, value: d }); }
      else diag('yFM');
      continue;
    }
    if (c === 'm') {
      if (s[i + 1] === 'v') { // mv[0..127]: module volume (mmldrv2.txt)
        i += 2; const n = readNum(false);
        if (n !== null) events.push({ type: 'moduleVol', tick: st.tick, value: Math.max(0, Math.min(127, n)) });
        continue;
      }
      // m0/m1: channel mask (MASK) -- while masked, the genuine
      // sequencer suppresses the channel's key on/off.
      i++; const n = readNum(false);
      if (n !== null) events.push({ type: 'mask', tick: st.tick, value: n ? 1 : 0 });
      continue;
    }
    if (c === 'M') { // M n: SPPCM mode (MdlDrvSPPCM::setMode)
      i++; const n = readNum(false);
      // v30: the SPPCM virtual device source (sppcm.cpp, supplied
      // 2026-12-26) defines what the mode register does, so this is
      // now an event the SPPCM driver consumes (register 0x0B, plus
      // the generated noise tables for modes 3-5). The wavetable
      // (@ tone) synthesis path stays unimplemented — see
      // docs/SPPCM_DEVICE.md. Other chips' setMode is a base-class
      // no-op, so no diagnostic anywhere.
      if (n !== null) events.push({ type: 'mode', tick: st.tick, value: n });
      continue;
    }
    if (c === 'H') { // H hz[,bit]: SPPCM PCM rate / synthesize bit
      i++; const params = readParams();
      // v30: PCM_HZ -> SPPCM setPcmRate (register 0x09) and
      // setSynthesizeBit (register 0x06 mask) are defined by the
      // supplied device source (docs/SPPCM_DEVICE.md); the SPPCM
      // driver consumes this event. No-op on every other chip.
      events.push({ type: 'pcmHz', tick: st.tick, hz: params[0] ?? 0, bit: params.length > 1 ? params[1] : null });
      continue;
    }
    if (c === 'S') { // S n,n,n,n: sound-effect mode (SEMODE, YM2608)
      i++; const params = readParams();
      events.push({ type: 'seMode', tick: st.tick, params: [params[0] ?? 0, params[1] ?? 0, params[2] ?? 0, params[3] ?? 0] });
      continue;
    }
    if (c === 'A') { // A arpeggio / AC count / APL auto-portamento / AP auto-pan
      if (s.startsWith('APL', i)) {
        i += 3; const params = readParams();
        const mode = params[0] ?? 0;
        st.autoPol = mode > 0 ? { mode, tick: params[1] ?? 0 } : null;
        st.prevMidi = null; // genuine AUTO_POL resets iBefTone: the next note does not slide
        continue;
      }
      if (s.startsWith('AP', i)) { i += 2; skipParams(); diag('AP'); continue; } // AUTO_PAN has no drive() case in the genuine sequencer (it disables the channel -- a genuine bug, not reproduced)
      if (s.startsWith('AC', i)) { i += 2; const n = readNum(false); if (n !== null) st.arpCount = n; continue; }
      i++; const params = readParams();
      // A tick,off1,off2,... (max 6 offsets, 1/64 semitones);
      // tick 0 (or no offsets) turns the arpeggio off.
      if (params.length >= 2) st.arp = { step: params[0], offsets: params.slice(1, 7) };
      else st.arp = null;
      if (params.length >= 1 && params[0] === 0) st.arp = null;
      continue;
    }
    if (c === 'R') { // RV relative volume / RP rhythm part / R rhythm volume
      if (s.startsWith('RV', i)) {
        i += 2; const n = readStrictSigned();
        if (n !== null) st.relVol = Math.max(-15, Math.min(15, n));
        continue;
      }
      if (s.startsWith('RP', i)) { // RP rhythm part (R03, v34): module-wide key-on mask for the
        // ADPCM rhythm channels. The genuine sequencer dispatches
        // MMLDRV_CMD_RHYTHM_PART to the module driver's
        // setRhythmPart (mmldrv.cpp), and MdlDrvYM2610::onKey /
        // MdlDrvYM2608::onKey refuse key-on for rhythm channels
        // whose bit (1 << (ch-10)) is clear while the mask is
        // nonzero (mask 0 = all channels). Recorded as an event;
        // the YM2610 driver applies it (opn-family.js). The old
        // "no chip reads it" note was wrong for the OPN family.
        i += 2; const n = readNum(false);
        if (n !== null) events.push({ type: 'rhythmPart', tick: st.tick, value: n & 0xFF });
        continue;
      }
      i++; const n = readNum(false);
      if (n !== null) events.push({ type: 'rhythmVol', tick: st.tick, value: Math.max(0, Math.min(127, n)) });
      continue;
    }
    if (c === '(' || c === ')') { // (n = volume DOWN, )n = volume UP
      // (mmldrv.cpp VOLUME_DOWN/UP): with a v-step in effect the
      // STEP moves by n; with iVol15 = -1 (after a direct V) the
      // raw iVolume moves by n. Default n = 1.
      i++; const n = readNum(false) ?? 1;
      const d = (c === '(' ? -n : n);
      if (st.iVol15 !== null && st.iVol15 !== undefined) {
        const step = Math.max(0, Math.min(15, st.iVol15 + d));
        st.iVol15 = step; st.iVolume = VOL_TBL[step]; st.vol = step; st.volScale = 15;
      } else {
        st.iVolume = Math.max(0, Math.min(127, st.iVolume + d));
        st.vol = st.iVolume; st.volScale = 127;
      }
      continue;
    }
    if (c === '!') { i++; readNum(false); continue; } // leftover macro ref (should have been expanded)
    // unknown: skip char + following numbers/commas
    diag('unknown:' + c);
    i++;
    while (i < s.length && /[0-9,.\-+x]/.test(s[i])) i++;
  }
  flushTie();
  events.loopTick = st.loopTick;
  events.endTick = st.tick;
  return events;
}

// tick -> seconds using the song tempo map
export function tickToSec(song, tick) {
  let sec = 0, prev = 0, tempo = song.tempoMap[0][1];
  for (const [t, tp] of song.tempoMap) {
    if (t >= tick) break;
    sec += (t - prev) * 60 / (tempo * QUARTER);
    prev = t; tempo = tp;
  }
  sec += (tick - prev) * 60 / (tempo * QUARTER);
  return sec;
}
