// WEB版MMLDRV main-thread app (general UI).
// Sources of songs:
//   - preset: built-in VALKEN / HYDDRA under presets/ (fetched over
//     HTTP). These play WITH the fitted per-song staging in
//     mix-gains.js (docs/BALANCE.md), as before.
//   - paste / file: user-supplied MML. These play at NEUTRAL staging
//     (worklet init flag neutralMix) even if their module signature
//     happens to match a preset song.
// Compilation / sample resolution live in src/prepare.js (shared with
// the headless verification tools). Master volume is a plain
// GainNode on this side; the worklet protocol carries one op stream
// per channel (prepare.js workletChannels) plus the module-level
// setup ops, and the per-module user volume sliders (init field
// moduleGains + live 'moduleGain' messages, applied in the worklet
// on top of whichever staging is in effect).

import { tickToSec } from './compiler.js?v=v20';
import { compileSong, resolveSamples, workletChannels, workletSamples, classifyInputFile, usedSampleEntries } from './prepare.js?v=v20';
import { highlightText, markSelection } from './editor-highlight.js?v=v20';
import { findAllMatches, pickNextIndex, pickPrevIndex, replaceAllText, expandReplacement } from './editor-search.js?v=v20';
import { createEditorSync, editorChannelName } from './editor-sync.js?v=v20';
import { createEditorRemote, editorRemoteChannelName } from './editor-remote.js?v=v20';
import { APP_VERSION } from './version.js?v=v20';
import { mixGainsFor } from './mix-gains.js?v=v20';
import { extractZipEntries, inflateRawViaDecompressionStream } from './zip-extract.js?v=v20';
import { encodeSjis } from './sjis-encode.js?v=v20';
import { createStoreZip } from './zip-store.js?v=v20';
import { loadSongGains, saveSongGains } from './gain-store.js?v=v20';
import * as wavExportModule from './wav-export.js?v=v20';

const $ = (id) => document.getElementById(id);
// Version display (user request, 2026-12-23): the current edition
// is always visible next to the title, from the single constant in
// src/version.js (the same string the flat build uses for ?v=).
const appVersionEl = $('appVersion');
if (appVersionEl) appVersionEl.textContent = APP_VERSION;
// Pop-out editor mode: this same page, opened as
// index.html?editor=popup by the main page's 「別窓で開く」,
// boots as an editor-only window whose text syncs with the main
// page over BroadcastChannel (src/editor-sync.js). Playback is
// disabled in this mode (the playback section is hidden by the
// body.popupEditor CSS in index.html, and loadAndPlay is guarded).
const IS_POPUP = new URLSearchParams(location.search).get('editor') === 'popup';
if (IS_POPUP) {
  document.body.classList.add('popupEditor');
  document.title = 'MMLエディタ — WEB版MMLDRV';
}
// ---------- element wiring guard (v18) ----------
// Every top-level control registration goes through wire(): when
// an element is absent, the registration is skipped and collected
// for a visible report at the end of this module, instead of
// throwing a TypeError that silently kills EVERY registration
// below it in this single module pass. The realistic cause of a
// missing element is a stale index.html served from the browser
// cache paired with a newer app.js: every module URL carries the
// ?v= cache-bust query, but index.html itself cannot, so after an
// upload the page can be one edition older than its script (this
// project's recurring cache-mix failure shape). v17 field report:
// "the file picker no longer loads (drag & drop works)" — the
// v16->v17 diff does not touch the input path at all and the
// shipped package passes a full picker round trip (see
// tools/verify-file-input.mjs), so the picker code itself was not
// the defect; this guard removes the structural fragility that
// lets one missing element take unrelated controls down with it,
// and the end-of-module report tells the user to hard-reload
// instead of leaving the failure silent.
const missingWiring = [];
function wire(id, ev, fn) {
  const el = $(id);
  if (!el) { missingWiring.push(`#${id}`); return null; }
  el.addEventListener(ev, fn);
  return el;
}
let ctx = null, node = null, gainNode = null;
let current = null; // { name, source, song, built, sampleData, missing, status, totalSec }
const sampleStore = new Map(); // lowercase name -> { name, data: ArrayBuffer }

// ---------- editor file identity (developer request, 2026-12-22) --
// When an MML file is loaded into the editor (file picker or drag &
// drop), its name and detected encoding are remembered: the name is
// shown next to the file input, it is used as the song name when the
// editor content is (re)loaded, and it becomes the file name of the
// MML / bundle downloads.
let editorFileName = null;
let editorEncoding = 'shift_jis';

// Decode an MML file buffer. Real mmldrv2 files are Shift_JIS, but
// UTF-8 files exist too: when the buffer carries non-ASCII bytes AND
// decodes as UTF-8 without errors it is UTF-8 (genuine Shift_JIS
// kanji text is never valid UTF-8, so existing files keep decoding
// exactly as before); anything else is Shift_JIS.
function decodeMmlBuffer(buf) {
  const bytes = new Uint8Array(buf);
  let hasHigh = false;
  for (let i = 0; i < bytes.length; i++) if (bytes[i] >= 0x80) { hasHigh = true; break; }
  if (hasHigh) {
    try { return { text: new TextDecoder('utf-8', { fatal: true }).decode(buf), encoding: 'utf-8' }; }
    catch { /* not UTF-8: fall through to Shift_JIS */ }
  }
  return { text: new TextDecoder('shift_jis').decode(buf), encoding: 'shift_jis' };
}
function renderEditorFileName() {
  const el = $('editorFileName');
  if (!el) return;
  el.textContent = editorFileName
    ? `編集中のファイル: ${editorFileName}（${editorEncoding === 'utf-8' ? 'UTF-8' : 'Shift_JIS'}）`
    : '';
}

// ---------- per-module volume sliders ----------
// userGainDb: module number -> user offset in dB (default 0). The
// offset multiplies ON TOP of the staging that applies to the load
// mode (preset = fitted mix-gains.js values, user MML = unity), so
// the defaults reproduce the previous behaviour exactly; the sliders
// only exist so the user can rebalance e.g. SPW against the FM
// modules for songs loaded as user MML (whose approved balance, if
// any, is not applied). Values are remembered PER SONG in this
// browser (localStorage), so a balance tuned by ear comes back the
// next time the same song is loaded, and one song's tuning never
// leaks into another.
//
// The storage key is a STABLE song identity (src/gain-store.js):
// the song title, else the file/preset name — never the text
// itself. Up to v15 the key was a hash of the full MML text, so
// ANY edit changed the key, the restore found nothing, and the
// sliders reset on every re-load (user report, 2026-12-24:
// 「読み込むとモジュールバランスがいちいちリセットされる」).
// Loading itself never resets the sliders now; it only restores
// what was saved for this song (gain-store also migrates balances
// saved under the old text-hash keys).
const userGainDb = {};
let gainStoreKey = null;
function saveUserGains() {
  if (!gainStoreKey) return;
  try { saveSongGains(localStorage, gainStoreKey, userGainDb); }
  catch { /* storage unavailable (private mode etc.): session-only */ }
}
function restoreUserGains(text, song, name, built) {
  for (const k of Object.keys(userGainDb)) delete userGainDb[k];
  try {
    const r = loadSongGains(localStorage, {
      text, title: song ? song.title : '', name,
      modules: built ? built.modules : [],
    });
    gainStoreKey = r.key;
    Object.assign(userGainDb, r.gains);
    if (r.migrated) log('ℹ 保存済みモジュールバランスを新しい曲キーへ引き継ぎました');
  } catch { gainStoreKey = null; /* storage unavailable: start flat */ }
}
const dbToLin = (dbv) => Math.pow(10, dbv / 20);
const fmtDb = (dbv) => (dbv > 0 ? '+' : dbv < 0 ? '' : '±') + dbv.toFixed(1) + ' dB';
function userGainsForInit() {
  const out = {};
  if (!current) return out;
  for (const m of current.built.modules) {
    const v = userGainDb[m.module] || 0;
    if (v !== 0) out[m.module] = dbToLin(v);
  }
  return out;
}
function postModuleGain(mod) {
  if (node) node.port.postMessage({ type: 'moduleGain', module: mod, gain: dbToLin(userGainDb[mod] || 0) });
}
function renderModuleGains() {
  const box = $('moduleGains');
  if (!current) {
    box.innerHTML = '<span class="note">曲を読み込むとモジュールごとに調整できます</span>';
    return;
  }
  // Base staging actually in effect for this load (display only).
  const staging = current.source === 'preset' ? mixGainsFor(current.built.modules) : null;
  box.innerHTML = '';
  for (const m of current.built.modules) {
    const base = staging ? (staging.get(m.module) ?? 1) : 1;
    const row = document.createElement('div');
    row.className = 'mgain';
    row.innerHTML =
      `<span class="mgain-name">M${m.module} ${m.chip}</span>` +
      `<input type="range" min="-24" max="24" step="0.5" value="${userGainDb[m.module] || 0}">` +
      `<span class="mgain-val">${fmtDb(userGainDb[m.module] || 0)}</span>` +
      `<span class="mgain-base note">基準 ${current.source === 'preset' ? fmtDb(20 * Math.log10(base)) : '等倍'}</span>`;
    const slider = row.querySelector('input');
    const val = row.querySelector('.mgain-val');
    slider.addEventListener('input', () => {
      userGainDb[m.module] = parseFloat(slider.value);
      val.textContent = fmtDb(userGainDb[m.module]);
      saveUserGains();
      postModuleGain(m.module); // live: reaches the worklet mixer immediately
    });
    box.appendChild(row);
  }
}
wire('resetGains', 'click', () => {
  for (const k of Object.keys(userGainDb)) delete userGainDb[k];
  saveUserGains(); // forgets this song's saved balance too
  renderModuleGains();
  if (node && current) for (const m of current.built.modules) postModuleGain(m.module);
});

function log(msg) { $('log').textContent += msg + '\n'; $('log').scrollTop = 1e9; }
function fmtSec(sec) {
  if (!isFinite(sec)) sec = 0;
  const m = Math.floor(sec / 60), s = sec - m * 60;
  return `${m}:${s.toFixed(1).padStart(4, '0')}`;
}
// Invert tickToSec by binary search (tempoMap-aware).
function secToTick(song, sec) {
  let lo = 0, hi = song.totalTicks;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (tickToSec(song, mid) <= sec) lo = mid; else hi = mid - 1;
  }
  return lo;
}

// ---------- MML editor ----------
// The editor pane follows the mmldrv2 bundled editor's conventions
// (see index.html CSS notes and src/editor-highlight.js): line-number
// gutter, syntax colors rendered on a backdrop behind a transparent
// textarea, caret-line underline, error/issue line markers, tab = 4.
// Known tradeoff of the backdrop technique: the textarea's own text
// is transparent, so IME composition text is not visible inline while
// composing (committed text appears normally). MML input is almost
// entirely ASCII, so this is acceptable for v1.
const ta = $('mmlText');
// Cached editor element references (kept from the v12/v13
// DOM-adoption era; the v14 pop-out is a separate page instance
// and nothing moves any more, but the cached nodes keep the hot
// paths below uniform between the main page and the pop-out).
const editorEl = $('editor');
const gutterEl = $('gutter');
const gutterInnerEl = $('gutterInner');
const backdropCodeEl = $('backdropCode');
let edFontPx = 14; // matches --edfs default in index.html
let edLines = [], edNums = [];
let edCaretLine = 1;
let edErrorLine = null;       // 1-based line of a thrown compile error
let edIssueLines = new Set(); // 1-based lines from diagnostics.lineIssues
let edRenderQueued = false;
let editorSync = null; // BroadcastChannel sync (set up further down)
let editorRemote = null; // BroadcastChannel remote control (v15, ditto)
const escHtml = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function applyEditorMarks() {
  edLines.forEach((el, i) => {
    const ln = i + 1;
    el.classList.toggle('errline', ln === edErrorLine);
    el.classList.toggle('issueline', ln !== edErrorLine && edIssueLines.has(ln));
    el.classList.toggle('caret', ln === edCaretLine);
  });
  edNums.forEach((el, i) => {
    const ln = i + 1;
    el.classList.toggle('err', ln === edErrorLine);
    el.classList.toggle('issue', ln !== edErrorLine && edIssueLines.has(ln));
  });
}
function syncEditorScroll() {
  backdropCodeEl.style.transform = `translate(${-ta.scrollLeft}px, ${-ta.scrollTop}px)`;
  gutterInnerEl.style.transform = `translateY(${-ta.scrollTop}px)`;
}
function renderEditor() {
  const lines = ta.value.split('\n');
  // The selection is drawn HERE, in the backdrop (v16): the
  // textarea's own glyphs are transparent and its native
  // ::selection background paints in the textarea layer above the
  // backdrop, hiding the glyphs under an opaque block. Marking the
  // selected segments in the backdrop keeps the characters visible
  // on the selection color, like the genuine editor.
  const hl = markSelection(highlightText(ta.value), ta.selectionStart ?? 0, ta.selectionEnd ?? 0);
  gutterInnerEl.innerHTML = lines.map((_, i) => `<div class="gnum">${i + 1}</div>`).join('');
  backdropCodeEl.innerHTML = hl.map(segs =>
    '<div class="bl">' + segs.map(s => {
      const cls = [s.cls ? `tk-${s.cls}` : '', s.sel ? 'ed-sel' : ''].filter(Boolean).join(' ');
      return cls ? `<span class="${cls}">${escHtml(s.text)}</span>` : escHtml(s.text);
    }).join('') + '</div>'
  ).join('');
  edLines = [...backdropCodeEl.children];
  edNums = [...gutterInnerEl.children];
  gutterEl.style.width = `calc(${String(lines.length).length}ch + 26px)`;
  edCaretLine = ta.value.slice(0, ta.selectionStart).split('\n').length;
  applyEditorMarks();
  syncEditorScroll();
}
function queueRenderEditor() {
  if (edRenderQueued) return;
  edRenderQueued = true;
  requestAnimationFrame(() => { edRenderQueued = false; renderEditor(); });
}
function clearEditorMarks() {
  edErrorLine = null;
  edIssueLines = new Set();
  applyEditorMarks();
}
// Mirror of the genuine editor's error behaviour: red marker on the
// error line + GoTo that line (scroll & select it).
function markErrorLine(line) {
  edErrorLine = line;
  edIssueLines = new Set();
  applyEditorMarks();
  gotoEditorLine(line);
}
function gotoEditorLine(line) {
  const lines = ta.value.split('\n');
  const target = Math.min(Math.max(1, line), lines.length);
  let start = 0;
  for (let i = 0; i < target - 1; i++) start += lines[i].length + 1;
  const lh = edFontPx * 1.5;
  ta.focus();
  ta.setSelectionRange(start, start + lines[target - 1].length);
  ta.scrollTop = Math.max(0, (target - 1) * lh - lh * 2);
  edCaretLine = target;
  applyEditorMarks();
  syncEditorScroll();
}
ta.addEventListener('scroll', syncEditorScroll);
ta.addEventListener('input', () => {
  // Editing invalidates compile-time marks (positions may shift).
  if (edErrorLine !== null || edIssueLines.size) { edErrorLine = null; edIssueLines = new Set(); }
  // ...and any find/replace match positions.
  searchIndex = -1;
  if (findPanelEl.style.display !== 'none') refreshSearchCount();
  queueRenderEditor();
  // Mirror the edit to the other window (main <-> pop-out editor).
  if (editorSync) editorSync.notifyEdit(ta.value, { fileName: editorFileName, encoding: editorEncoding });
});
for (const ev of ['keyup', 'click', 'select']) ta.addEventListener(ev, () => {
  const ln = ta.value.slice(0, ta.selectionStart).split('\n').length;
  if (ln !== edCaretLine) { edCaretLine = ln; applyEditorMarks(); }
});
// Selection mirror (v16): whenever the textarea's selection range
// changes — mouse drag, Shift+click, Shift+arrows, or a
// programmatic setSelectionRange from find/replace — re-render the
// backdrop so its selection painting follows. mousemove with the
// button held covers drags in browsers that only fire 'select' on
// release; the rAF queue collapses the stream into one render.
let edSelStart = -1, edSelEnd = -1;
function syncSelectionRender() {
  if (ta.selectionStart === edSelStart && ta.selectionEnd === edSelEnd) return;
  edSelStart = ta.selectionStart;
  edSelEnd = ta.selectionEnd;
  queueRenderEditor();
}
for (const ev of ['select', 'keyup', 'click', 'mouseup']) ta.addEventListener(ev, syncSelectionRender);
ta.addEventListener('mousemove', (e) => { if (e.buttons & 1) syncSelectionRender(); });
ta.addEventListener('keydown', (e) => {
  if (e.key === 'Tab') {
    // Genuine editor: Tab inserts a literal tab (tab width 4).
    e.preventDefault();
    ta.setRangeText('\t', ta.selectionStart, ta.selectionEnd, 'end');
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
    e.preventDefault();
    loadAndPlay();
  } else if ((e.ctrlKey || e.metaKey) && !e.shiftKey && (e.key === 'f' || e.key === 'F')) {
    e.preventDefault();
    openFindPanel(false);
  } else if ((e.ctrlKey || e.metaKey) && !e.shiftKey && (e.key === 'h' || e.key === 'H')) {
    e.preventDefault();
    openFindPanel(true);
  } else if (e.key === 'F3' && findPanelEl.style.display !== 'none') {
    e.preventDefault();
    doFind(e.shiftKey ? -1 : 1);
  } else if (e.key === 'Escape' && findPanelEl.style.display !== 'none') {
    e.preventDefault();
    closeFindPanel();
  }
});
document.querySelectorAll('.fsBtn').forEach(b => b.addEventListener('click', () => {
  edFontPx = +b.dataset.fs;
  editorEl.style.setProperty('--edfs', edFontPx + 'px');
  document.querySelectorAll('.fsBtn').forEach(x => x.classList.toggle('on', x === b));
}));
// Compile the editor's current text on THIS page. Returns a
// structured result (also used as the reply payload when the
// pop-out editor remote-controls this page — see the remote
// block below): { ok:true, name, title, totalTicks, totalSec,
// missing } or { ok:false, error, errorLine? }.
function loadFromEditor() {
  const text = ta.value;
  if (!text.trim()) {
    $('status').textContent = 'MMLが空です';
    return { ok: false, error: 'MMLが空です' };
  }
  return loadMMLText(text, editorFileName || '貼り付けMML', 'paste');
}
function loadAndPlay() {
  // Pop-out (v15): Ctrl+Enter asks the MAIN page to load + play
  // (the pop-out itself cannot play — samples and the audio
  // engine live on the main page). Main page: load, then play.
  if (IS_POPUP) { remoteCommand('play'); return; }
  if (loadFromEditor().ok) $('play').click();
}

// ---------- editor find / replace (2026-12-23) ----------
// Modelled on the search / replace dialogs of the mmldrv2 bundled
// editor: 下検索 F3 / 上検索 Shift+F3, 置換して次へ, 全置換, and
// the options 大文字/小文字を区別・単語の検索・正規表現. The
// matching logic itself is pure and lives in src/editor-search.js
// (あいまい検索 from the genuine dialog is not implemented).
// All panel elements are cached at startup (see the note at the
// editor block above).
const findPanelEl = $('findPanel');
const findInputEl = $('findInput');
const replaceRowEl = $('replaceRow');
const replaceInputEl = $('replaceInput');
const findCountEl = $('findCount');
const replaceMsgEl = $('replaceMsg');
const findCaseEl = $('findCase');
const findWordEl = $('findWord');
const findRegexEl = $('findRegex');
let searchMatches = [];
let searchIndex = -1; // index into searchMatches of the selected match
let searchError = null;

function searchOpts() {
  return {
    caseSensitive: findCaseEl.checked,
    wholeWord: findWordEl.checked,
    regex: findRegexEl.checked,
  };
}
function refreshSearchMatches() {
  const r = findAllMatches(ta.value, findInputEl.value, searchOpts());
  searchMatches = r.matches;
  searchError = r.error;
  if (searchIndex >= searchMatches.length) searchIndex = -1;
}
function refreshSearchCount() {
  refreshSearchMatches();
  if (searchError) {
    findCountEl.textContent = `⚠ 正規表現エラー: ${searchError}`;
    return;
  }
  if (!findInputEl.value) { findCountEl.textContent = ''; return; }
  if (!searchMatches.length) { findCountEl.textContent = '見つかりません'; return; }
  findCountEl.textContent = searchIndex >= 0
    ? `${searchIndex + 1} / ${searchMatches.length} 件`
    : `${searchMatches.length} 件`;
}
// Select match i in the textarea and scroll it into view; the
// backdrop caret-line underline follows the selection start.
function selectSearchMatch(i) {
  if (i < 0 || i >= searchMatches.length) return;
  searchIndex = i;
  const m = searchMatches[i];
  ta.focus();
  ta.setSelectionRange(m.start, m.end);
  const lh = edFontPx * 1.5;
  const line = ta.value.slice(0, m.start).split('\n').length; // 1-based
  const firstVisible = Math.floor(ta.scrollTop / lh) + 1;
  const visibleLines = Math.max(1, Math.floor(ta.clientHeight / lh));
  if (line < firstVisible + 1 || line > firstVisible + visibleLines - 2)
    ta.scrollTop = Math.max(0, (line - 3) * lh);
  edCaretLine = line;
  applyEditorMarks();
  syncEditorScroll();
  refreshSearchCount();
}
function doFind(dir) {
  refreshSearchMatches();
  if (searchError || !searchMatches.length) { refreshSearchCount(); return; }
  const pick = dir >= 0
    ? pickNextIndex(searchMatches, ta.selectionStart, ta.selectionEnd)
    : pickPrevIndex(searchMatches, ta.selectionStart, ta.selectionEnd);
  if (pick.index >= 0) selectSearchMatch(pick.index);
}
function openFindPanel(withReplace) {
  findPanelEl.style.display = '';
  replaceRowEl.style.display = withReplace ? '' : 'none';
  replaceMsgEl.textContent = '';
  // Prefill from the current selection (single-line only), like the
  // genuine dialog does.
  const sel = ta.value.slice(ta.selectionStart, ta.selectionEnd);
  if (sel && !sel.includes('\n')) findInputEl.value = sel;
  searchIndex = -1;
  refreshSearchCount();
  if (withReplace) replaceInputEl.focus();
  else { findInputEl.focus(); findInputEl.select(); }
}
function closeFindPanel() {
  findPanelEl.style.display = 'none';
  ta.focus();
}
wire('openFind', 'click', () => openFindPanel(false));
wire('openReplace', 'click', () => openFindPanel(true));
wire('findClose', 'click', closeFindPanel);
wire('findNext', 'click', () => doFind(1));
wire('findPrev', 'click', () => doFind(-1));
if (findInputEl) {
  findInputEl.addEventListener('input', () => { searchIndex = -1; refreshSearchCount(); });
  for (const el of [findCaseEl, findWordEl, findRegexEl])
    if (el) el.addEventListener('change', () => { searchIndex = -1; refreshSearchCount(); });
  for (const el of [findInputEl, replaceInputEl]) {
    if (!el) continue;
    el.addEventListener('keydown', (e) => {
      if (e.key === 'F3') { e.preventDefault(); doFind(e.shiftKey ? -1 : 1); }
      else if (e.key === 'Enter' && el === findInputEl) { e.preventDefault(); doFind(e.shiftKey ? -1 : 1); }
      else if (e.key === 'Escape') { e.preventDefault(); closeFindPanel(); }
      else if ((e.ctrlKey || e.metaKey) && !e.shiftKey && (e.key === 'h' || e.key === 'H')) { e.preventDefault(); openFindPanel(true); }
      else if ((e.ctrlKey || e.metaKey) && !e.shiftKey && (e.key === 'f' || e.key === 'F')) { e.preventDefault(); openFindPanel(false); }
    });
  }
} else {
  missingWiring.push('#findInput');
}
// 置換して次へ: replace the current match when the selection is
// exactly one, then jump to the following match; otherwise just
// jump to the next match (genuine dialog behaviour).
wire('replaceOne', 'click', () => {
  refreshSearchMatches();
  if (searchError) { refreshSearchCount(); return; }
  const cur = searchMatches.findIndex(m => m.start === ta.selectionStart && m.end === ta.selectionEnd);
  if (cur < 0) { doFind(1); return; }
  const m = searchMatches[cur];
  const rep = expandReplacement(replaceInputEl.value, m, ta.value);
  ta.setRangeText(rep, m.start, m.end, 'end');
  ta.dispatchEvent(new Event('input', { bubbles: true })); // same invalidation path as typing
  replaceMsgEl.textContent = '1 件置換しました';
  refreshSearchMatches();
  const pick = pickNextIndex(searchMatches, m.start + rep.length, m.start + rep.length);
  if (pick.index >= 0) selectSearchMatch(pick.index);
  else refreshSearchCount();
});
// 全置換: whole-text replace; the editor content changes through
// the same 'input' invalidation path as a manual edit, so compile
// marks clear and a reload (読み込む) is needed, exactly like any
// other unsaved edit.
wire('replaceAll', 'click', () => {
  const r = replaceAllText(ta.value, findInputEl.value, replaceInputEl.value, searchOpts());
  if (r.error) { findCountEl.textContent = `⚠ 正規表現エラー: ${r.error}`; return; }
  if (!r.count) { replaceMsgEl.textContent = '置換対象が見つかりません'; return; }
  const caret = Math.min(ta.selectionStart, r.text.length);
  ta.value = r.text;
  ta.setSelectionRange(caret, caret);
  ta.dispatchEvent(new Event('input', { bubbles: true }));
  searchIndex = -1;
  refreshSearchCount();
  replaceMsgEl.textContent = `${r.count} 件置換しました`;
});

// ---------- pop-out editor window (2026-12-23; v14 redesign) ---
// 「別窓で開く」 opens THIS page again with ?editor=popup: the
// pop-out is a separate page instance booted in editor-only mode
// (body.popupEditor CSS hides everything but the editor section
// and stretches the editor to fill the window; playback is off).
// The two instances sync their editor text over a
// BroadcastChannel (src/editor-sync.js): edits on either side
// appear on the other immediately, the file name/encoding travel
// with the text, and closing the pop-out cannot affect the main
// page at all — no DOM is moved, no placeholder, no restore path.
//
// Why the redesign: the v12/v13 design moved #editorDock into the
// popup's document and back. On the real browser (v13, publicly
// hosted) the first open worked and the dock returned on ×-close,
// but the second click then produced NO effect whatsoever — no
// popup, no placeholder switch, no log line — even though every
// branch of the v13 state machine either moves the dock or logs,
// and its state was provably reset (the dock only comes back via
// the reset path). The click therefore never reached the state
// machine: the trigger button and its listener lived inside the
// very subtree being adopted across documents. See WORKLOG
// (2026-12-23, v14) for the full post-mortem. This design removes
// the whole class: the button never leaves the main document,
// opening is a single window.open in the click handler, and EVERY
// outcome (opened / blocked / exception) is reported in the log
// and the status line — silence is not a possible result.
function applyRemoteEditorState(s) {
  // Another window's edit arrived. Apply it WITHOUT dispatching
  // 'input' (programmatic value sets do not fire one anyway), so
  // no echo is generated; src/editor-sync.js dedupes as a second
  // line of defence. Compile marks clear exactly as for a local
  // edit, since positions may have shifted.
  if (s.fileName !== undefined && s.fileName !== editorFileName) {
    editorFileName = s.fileName;
    if (s.encoding) editorEncoding = s.encoding;
    renderEditorFileName();
  }
  if (s.text === ta.value) return;
  const caret = Math.min(ta.selectionStart, s.text.length);
  ta.value = s.text;
  try { ta.setSelectionRange(caret, caret); } catch { /* popup not focused etc. */ }
  if (edErrorLine !== null || edIssueLines.size) { edErrorLine = null; edIssueLines = new Set(); }
  searchIndex = -1;
  if (findPanelEl.style.display !== 'none') refreshSearchCount();
  renderEditor();
}
try {
  if (typeof BroadcastChannel !== 'undefined') {
    const bc = new BroadcastChannel(editorChannelName(APP_VERSION));
    editorSync = createEditorSync({
      channel: bc,
      clientId: `${IS_POPUP ? 'popup' : 'main'}:${Math.random().toString(36).slice(2)}`,
      initiallySynced: !IS_POPUP,
      getState: () => ({ text: ta.value, fileName: editorFileName, encoding: editorEncoding }),
      onRemoteState: applyRemoteEditorState,
    });
    if (IS_POPUP) {
      editorSync.requestState();
      // No main page answered (pop-out URL opened directly):
      // become authoritative after a grace period so edits can
      // still be broadcast to any later peer.
      setTimeout(() => { if (editorSync) editorSync.markSynced(); }, 1500);
      log('ℹ エディタ専用モードで開きました（メイン画面と編集内容を同期します。「読み込む」「再生」「停止」はメイン画面へ指令を送ります）');
    }
  } else if (IS_POPUP) {
    log('⚠ このブラウザでは別窓との同期（BroadcastChannel）が使えないため、編集は同期されません');
  }
} catch (e) {
  editorSync = null;
  log('⚠ 別窓との同期を開始できませんでした: ' + e.message);
}
wire('popoutEditor', 'click', () => {
  if (IS_POPUP) return; // hidden in pop-out mode; never nest
  let w = null;
  try {
    const url = new URL(location.href);
    url.search = '?editor=popup';
    // Directly inside the user gesture, fresh '_blank' target on
    // every click: no named-window reuse, no state to go stale.
    w = window.open(url.href, '_blank', 'width=1100,height=750');
  } catch { w = null; }
  if (w) {
    log('ℹ エディタを別窓で開きました（編集内容はメイン画面と双方向に同期されます）');
    $('status').textContent = 'エディタを別窓で開きました';
    try { w.focus(); } catch { /* best effort */ }
  } else {
    log('⚠ 別窓を開けませんでした（ポップアップがブロックされた可能性があります）');
    $('status').textContent = '別窓を開けませんでした';
  }
});

// ---------- pop-out remote control (2026-12-24; v15) ----------
// The pop-out editor is a remote control for the main page
// (src/editor-remote.js). Its 読み込む / 再生 / 停止 buttons send
// commands over a BroadcastChannel; the main page executes them
// (compile with its sample store, play/stop its audio engine)
// and replies with a structured result, which the pop-out shows
// as a status line in its remote bar. Every outcome is visible:
// a compile reports its total ticks / missing samples, a compile
// error reports its line, and no answer at all reports
// 「メイン画面が開いていません」 — the v14 silent local compile
// (「読み込むが効いてない」) cannot recur.
//
// The command payload carries the pop-out's current text, so
// the main page compiles exactly what the pop-out shows even if
// a text-sync message is still in flight.
function setRemoteStatus(text) {
  const el = $('remoteStatus');
  if (el) el.textContent = text;
}
let remotePlaying = false;
function renderRemoteButtons() {
  const p = $('remotePlay'), s = $('remoteStop');
  if (!p || !s) return;
  p.disabled = remotePlaying;
  s.disabled = !remotePlaying;
}
function onRemotePlayState(state) {
  remotePlaying = !!state.playing;
  renderRemoteButtons();
  if (state.playing) setRemoteStatus('▶ メイン画面で再生中です');
  else if (state.ended) setRemoteStatus('メイン画面で再生が終了しました');
  else if (state.audioState && state.audioState !== 'running')
    setRemoteStatus('⚠ メイン画面の自動再生制限で音が出ていません（メイン画面を一度クリックしてから、もう一度再生してください）');
}
async function remoteCommand(cmd) {
  if (!editorRemote) {
    setRemoteStatus('⚠ このブラウザでは別窓リモコン（BroadcastChannel）が使えません');
    return;
  }
  const label = { load: '読み込み', play: '再生', stop: '停止' }[cmd] || cmd;
  setRemoteStatus(`メイン画面で${label}を実行中…`);
  const r = await editorRemote.sendCommand(cmd, {
    text: ta.value, fileName: editorFileName, encoding: editorEncoding,
  });
  if (r.timeout) {
    setRemoteStatus('⚠ メイン画面が開いていません（応答がありませんでした）');
    return;
  }
  if (cmd === 'load' || (cmd === 'play' && !r.ok)) {
    if (r.ok) {
      setRemoteStatus(
        `✔ メイン画面で読み込み完了: ${r.name || ''}${r.title ? ' — ' + r.title : ''}（総Tick ${r.totalTicks} / 約 ${fmtSec(r.totalSec || 0)}）`
        + (r.missing && r.missing.length ? ` ／ ⚠ サンプル未読込 ${r.missing.length} 件: ${r.missing.join(', ')}` : ''));
    } else {
      setRemoteStatus(`⚠ コンパイルエラー${r.errorLine ? `（${r.errorLine}行目）` : ''}: ${r.error || '不明なエラー'}`);
      if (r.errorLine) markErrorLine(r.errorLine);
    }
    return;
  }
  if (cmd === 'play') {
    if (r.playing) {
      remotePlaying = true;
      renderRemoteButtons();
      setRemoteStatus('▶ メイン画面で再生中です');
    } else if (r.audioState && r.audioState !== 'running') {
      setRemoteStatus('⚠ メイン画面の自動再生制限で音が出ていません（メイン画面を一度クリックしてから、もう一度再生してください）');
    } else {
      setRemoteStatus('⚠ メイン画面で再生を開始できませんでした');
    }
    return;
  }
  if (cmd === 'stop') {
    remotePlaying = false;
    renderRemoteButtons();
    setRemoteStatus(r.ok ? '■ メイン画面で停止しました' : `⚠ 停止できませんでした: ${r.error || '不明なエラー'}`);
  }
}
// Main-page side: execute a command from a pop-out.
async function executeRemoteCommand(cmd, payload) {
  if ((cmd === 'load' || cmd === 'play') && payload && typeof payload.text === 'string'
      && payload.text !== ta.value) {
    applyRemoteEditorState({
      text: payload.text,
      fileName: payload.fileName ?? null,
      encoding: payload.encoding ?? null,
    });
    // Keep the sync layer's shared-text view consistent with
    // what was just applied, so it is not echoed back and forth.
    if (editorSync) editorSync.notifyEdit(ta.value, { fileName: editorFileName, encoding: editorEncoding });
  }
  if (cmd === 'load') {
    const r = loadFromEditor();
    log(r.ok ? '🖥 別窓からの指令で読み込みました' : '🖥 別窓からの指令で読み込みましたが、エラーでした');
    return r;
  }
  if (cmd === 'play') {
    if (!current || loadedText !== ta.value) {
      const r = loadFromEditor();
      if (!r.ok) {
        log('🖥 別窓からの再生指令: コンパイルエラーのため再生できませんでした');
        return r;
      }
    }
    log('🖥 別窓からの指令で再生します');
    return startPlayback();
  }
  if (cmd === 'stop') {
    log('🖥 別窓からの指令で停止します');
    stopPlayback();
    return { ok: true, playing: false };
  }
  return { ok: false, error: `未知の指令です: ${cmd}` };
}
try {
  if (typeof BroadcastChannel !== 'undefined') {
    const rbc = new BroadcastChannel(editorRemoteChannelName(APP_VERSION));
    if (IS_POPUP) {
      editorRemote = createEditorRemote({
        channel: rbc,
        clientId: `remote-popup:${Math.random().toString(36).slice(2)}`,
        onPlayState: onRemotePlayState,
      });
      setRemoteStatus('メイン画面へ接続中…');
      editorRemote.ping().then((alive) => {
        setRemoteStatus(alive
          ? 'メイン画面と接続しています（「読み込む」「再生」「停止」はメイン画面で実行されます）'
          : '⚠ メイン画面が開いていません（読み込み・再生にはメイン画面が必要です）');
      });
      wire('remoteLoad', 'click', () => remoteCommand('load'));
      wire('remotePlay', 'click', () => remoteCommand('play'));
      wire('remoteStop', 'click', () => remoteCommand('stop'));
      renderRemoteButtons();
    } else {
      editorRemote = createEditorRemote({
        channel: rbc,
        clientId: `remote-main:${Math.random().toString(36).slice(2)}`,
        onCommand: executeRemoteCommand,
      });
    }
  } else if (IS_POPUP) {
    setRemoteStatus('⚠ このブラウザでは別窓リモコン（BroadcastChannel）が使えません');
  }
} catch (e) {
  editorRemote = null;
  if (IS_POPUP) setRemoteStatus('⚠ 別窓リモコンを開始できませんでした: ' + e.message);
  log('⚠ 別窓リモコンを開始できませんでした: ' + e.message);
}

// ---------- diagnostics / info rendering ----------
// Store keys of the samples the CURRENT song actually uses
// (references resolved ok, plus the real file behind a .wav twin),
// for the ● marks in the sample list.
function usedStoreKeys() {
  const keys = new Set();
  if (!current) return keys;
  for (const s of current.status) {
    if (s.state === 'ok') keys.add(s.file.toLowerCase());
    else if (s.state === 'twin') keys.add(s.via.toLowerCase());
  }
  return keys;
}
// The loaded-samples list: every file in the store, ● on the ones
// the current song references (developer request, 2026-12-22).
function storeListItems() {
  if (!sampleStore.size) return [];
  const used = usedStoreKeys();
  const items = ['<li class="note">— 読込済みサンプル（● = この曲で使用中）—</li>'];
  for (const entry of sampleStore.values())
    items.push(used.has(entry.name.toLowerCase())
      ? `<li><span class="st-used">●</span> ${entry.name}</li>`
      : `<li><span class="note">○</span> ${entry.name}</li>`);
  return items;
}
function renderInfo() {
  const diag = $('diag');
  if (!current) {
    $('songInfo').textContent = 'まだ曲が読み込まれていません';
    diag.innerHTML = '';
    $('sampleList').innerHTML = storeListItems().join('');
    $('play').disabled = true;
    renderModuleGains();
    return;
  }
  const { song, built } = current;
  const rows = built.modules.map(m =>
    `<tr><td>M${m.module}</td><td>${m.chip}</td><td>${m.chip === 'YM2151' && m.clock ? (m.clock / 1e6).toFixed(6).replace(/0+$/, '').replace(/\.$/, '') + ' MHz' : '—'}</td><td>${m.channels.join(', ')}</td><td>${m.notes}</td></tr>`).join('');
  $('songInfo').innerHTML =
    `<b>${current.name}</b>${song.title ? ' — ' + song.title : ''}<br>` +
    `総Tick ${built.totalTicks} / 約 ${tickToSec(song, built.totalTicks).toFixed(1)} 秒 / ops ${built.ops.length}` +
    `<table style="margin-top:8px"><tr><th>モジュール</th><th>チップ</th><th>クロック</th><th>ch</th><th>音数</th></tr>${rows}</table>`;

  let html = '';
  const uns = Object.entries(song.diagnostics.unsupported);
  if (uns.length) html += `<div class="warn">⚠ 未対応コマンド: ${uns.map(([k, v]) => `${k}×${v}`).join(', ')}</div>`;
  for (const li of (song.diagnostics.lineIssues || []).slice(0, 10))
    html += `<div class="warn">⚠ ${li.line ? li.line + '行目: ' : ''}${li.message}</div>`;
  for (const n of song.diagnostics.notes.slice(0, 10)) html += `<div>note: ${n}</div>`;
  if (current.missing.length)
    html += `<div class="err">⚠ SPWサンプル ${current.missing.length} 件が未読込です（その音は鳴りません）: ${current.missing.join(', ')}</div>`;
  diag.innerHTML = html;

  // per-reference status list: ● = this reference resolves (the
  // song uses the sample), × = not loaded / failed
  const items = current.status.map(s => {
    if (s.state === 'ok') return `<li><span class="st-used">●</span> ${s.file}</li>`;
    if (s.state === 'twin') return `<li><span class="st-used">●</span> ${s.file}（${s.via} で代替）</li>`;
    if (s.state === 'error') return `<li><span class="st-missing">×</span> ${s.file}（デコード失敗: ${s.error}）</li>`;
    return `<li><span class="st-missing">×</span> ${s.file}（未読込）</li>`;
  });
  items.push(...storeListItems());
  $('sampleList').innerHTML = items.join('');
  $('play').disabled = false;
  $('pos').textContent = `0:00.0 / ${fmtSec(tickToSec(song, built.totalTicks))}（tick 0 / ${built.totalTicks}）`;
  $('progFill').style.width = '0%';
  renderModuleGains();
}

function refreshSamples() {
  if (!current) { renderInfo(); return; } // still show the store list (● marks)
  const r = resolveSamples(current.song, sampleStore);
  current.sampleData = r.sampleData;
  current.missing = r.missing;
  current.status = r.status;
  renderInfo();
}

// ---------- song loading ----------
// The editor text that produced `current` (null when nothing is
// loaded). The pop-out remote's 'play' compares it with the
// pop-out's text to decide whether a (re)compile is needed first.
let loadedText = null;
function loadMMLText(text, name, source) {
  let compiled;
  try {
    compiled = compileSong(text);
  } catch (e) {
    current = null;
    loadedText = null;
    renderInfo();
    $('diag').innerHTML = `<div class="err">⚠ コンパイルエラー${e.line ? `（${e.line}行目）` : ''}: ${e.message}</div>`;
    $('status').textContent = '読み込みに失敗しました';
    log(`⚠ ${name}: コンパイルエラー${e.line ? `（${e.line}行目）` : ''}: ${e.message}`);
    if (e.line && source !== 'preset') markErrorLine(e.line);
    return { ok: false, error: e.message, errorLine: e.line || null };
  }
  restoreUserGains(text, compiled.song, name, compiled.built);
  current = {
    name, source,
    song: compiled.song, built: compiled.built,
    sampleData: {}, missing: [], status: [],
  };
  loadedText = text;
  refreshSamples();
  // Editor line marks reflect the editor's own text; preset loads do
  // not touch the textarea, so they clear any stale marks instead.
  if (source !== 'preset') {
    edErrorLine = null;
    edIssueLines = new Set((compiled.song.diagnostics.lineIssues || []).filter(i => i.line).map(i => i.line));
    applyEditorMarks();
  } else {
    clearEditorMarks();
  }
  const { song, built } = current;
  log(`🎵 ${name}${song.title ? ' — ' + song.title : ''}（${source === 'preset' ? 'プリセット' : 'ユーザーMML'}）`);
  log(`モジュール: ${built.modules.map(m => `M${m.module}=${m.chip}(${m.channels.length}ch/${m.notes}音)`).join('  ')}`);
  if (current.missing.length) log(`⚠ SPWサンプル未読込: ${current.missing.join(', ')}`);
  $('status').textContent = '準備完了 — 再生できます';
  return {
    ok: true, name,
    title: song.title || null,
    totalTicks: built.totalTicks,
    totalSec: tickToSec(song, built.totalTicks),
    missing: [...current.missing],
  };
}

async function addSampleFiles(fileList) {
  let added = 0;
  for (const f of [...fileList]) {
    if (classifyInputFile(f.name) === 'zip') {
      // ZIP archives are unpacked in place (src/zip-extract.js, no
      // external libraries); the .wav/.mpd entries inside register
      // under their BASE name, folder hierarchy ignored, matching
      // the usual name-based sample resolution (2026-12-22).
      try {
        const { entries, failures } = await extractZipEntries(await f.arrayBuffer(), inflateRawViaDecompressionStream);
        let zipAdded = 0, skipped = 0;
        for (const e of entries) {
          const base = e.name.split(/[\\/]/).pop();
          if (classifyInputFile(base) !== 'sample') { skipped++; continue; }
          sampleStore.set(base.toLowerCase(), { name: base, data: e.data });
          zipAdded++;
        }
        for (const fl of failures) log(`⚠ ZIP内エントリ読込失敗: ${fl.name}（${fl.error}）`);
        log(`ZIP展開: ${f.name} から ${zipAdded} 件追加${skipped ? `（対象外 ${skipped} 件をスキップ）` : ''}`);
        added += zipAdded;
      } catch (err) {
        log(`⚠ ZIP読込失敗: ${f.name}（${err.message}）`);
      }
      continue;
    }
    if (classifyInputFile(f.name) !== 'sample') continue;
    sampleStore.set(f.name.toLowerCase(), { name: f.name, data: await f.arrayBuffer() });
    added++;
  }
  if (added) {
    log(`サンプル追加: ${added} 件（累計 ${sampleStore.size} 件）`);
    refreshSamples();
  }
  return added;
}

// ---------- presets ----------
async function loadPresets() {
  let manifest;
  try { manifest = await (await fetch('presets/manifest.json')).json(); }
  catch { return; } // no preset bundle bundled (public build): the
  // preset section stays hidden (it starts as display:none).
  $('presetSection').style.display = '';
  const box = $('presets');
  box.innerHTML = '';
  for (const p of manifest) {
    const b = document.createElement('button');
    b.className = 'preset';
    b.textContent = '▶ ' + p.label;
    b.addEventListener('click', async () => {
      b.disabled = true;
      try {
        const base = `presets/${p.id}/`;
        const mmlBuf = await (await fetch(base + p.mml)).arrayBuffer();
        for (const name of p.samples) {
          const data = await (await fetch(base + 'pcm_spw/' + name)).arrayBuffer();
          sampleStore.set(name.toLowerCase(), { name, data });
        }
        loadMMLText(new TextDecoder('shift_jis').decode(mmlBuf), p.mml, 'preset');
      } catch (e) {
        log('⚠ プリセット読込失敗: ' + e.message);
        $('status').textContent = 'プリセット読込に失敗しました';
      }
      b.disabled = false;
    });
    box.appendChild(b);
  }
}

// ---------- input wiring ----------
// One shared path for the file picker and every drop target: the
// first MML-classified file goes into the editor (its name and
// encoding are remembered), everything else (samples / ZIP
// archives) goes to the sample store. No accept= filter anywhere
// (iPad Safari would gray out uppercase .MML / .ZIP spellings), so
// classification happens in code via classifyInputFile.
async function loadMmlFile(f) {
  const { text, encoding } = decodeMmlBuffer(await f.arrayBuffer());
  editorFileName = f.name;
  editorEncoding = encoding;
  renderEditorFileName();
  ta.value = text;
  renderEditor();
  if (editorSync) editorSync.notifyEdit(text, { fileName: editorFileName, encoding: editorEncoding });
  loadMMLText(text, f.name, 'file');
  if (encoding === 'utf-8')
    log(`ℹ ${f.name} は UTF-8 として読み込みました（ダウンロード時は Shift_JIS に変換されます）`);
}
async function loadFiles(files) {
  const mml = files.find(f => classifyInputFile(f.name) === 'mml');
  const samples = files.filter(f => classifyInputFile(f.name) !== 'mml');
  if (mml) await loadMmlFile(mml);
  if (samples.length) await addSampleFiles(samples);
}
// 「読み込む」: on the main page this compiles locally. In the
// pop-out it is a REMOTE command (v15): the main page compiles
// its (synced) copy with its own sample store, and the outcome
// comes back as a status line in the pop-out. The v14 behaviour
// — a local compile inside the pop-out whose status / song info
// / diagnostics all live in sections hidden by the pop-out CSS,
// and whose result never left the pop-out — is why the button
// appeared dead (「効いてない」).
wire('loadText', 'click', () => {
  if (IS_POPUP) { remoteCommand('load'); return; }
  loadFromEditor();
});
wire('loadDemo', 'click', async () => {
  try {
    const text = await (await fetch('demo.mml')).text();
    editorFileName = 'demo.mml'; // demo.mml is UTF-8 (fetch().text())
    editorEncoding = 'utf-8';
    renderEditorFileName();
    ta.value = text;
    renderEditor();
    if (editorSync) editorSync.notifyEdit(text, { fileName: editorFileName, encoding: editorEncoding });
    loadMMLText(text, 'デモMML', 'paste');
  } catch (e) {
    log('⚠ デモ読込失敗: ' + e.message);
    $('status').textContent = 'デモの読み込みに失敗しました';
  }
});
wire('mmlFile', 'change', async (e) => {
  const files = [...e.target.files];
  e.target.value = '';
  if (files.length) await loadFiles(files);
});
wire('sampleFiles', 'change', async (e) => {
  await addSampleFiles(e.target.files);
  e.target.value = '';
});
const dz = $('dropZone');
for (const ev of ['dragenter', 'dragover']) dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.add('over'); });
for (const ev of ['dragleave', 'drop']) dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.remove('over'); });
dz.addEventListener('drop', async (e) => { await loadFiles([...e.dataTransfer.files]); });
// The editor pane itself is a drop target too (developer request,
// 2026-12-22): dropping an .mml on the editor loads it there.
const edPane = editorEl;
for (const ev of ['dragenter', 'dragover']) edPane.addEventListener(ev, (e) => { e.preventDefault(); edPane.classList.add('over'); });
for (const ev of ['dragleave', 'drop']) edPane.addEventListener(ev, (e) => { e.preventDefault(); edPane.classList.remove('over'); });
edPane.addEventListener('drop', async (e) => { await loadFiles([...e.dataTransfer.files]); });

// ---------- downloads (developer request, 2026-12-22) ----------
function downloadBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}
// The editor content, encoded as Shift_JIS (with CRLF line breaks)
// under the remembered file name. A source file that was read as
// UTF-8 is CONVERTED, and the conversion is stated in the log.
function editorMmlBytes() {
  const { bytes, replaced } = encodeSjis(ta.value);
  if (editorEncoding === 'utf-8')
    log('ℹ 元のファイルは UTF-8 で読み込んだため、ダウンロードは Shift_JIS に変換しています');
  if (replaced)
    log(`⚠ Shift_JIS に変換できない文字 ${replaced} 件を ? に置き換えました`);
  return bytes;
}
wire('downloadMml', 'click', () => {
  if (!ta.value.trim()) { log('⚠ ダウンロードするMMLがエディタにありません'); return; }
  const name = editorFileName || 'song.mml';
  const bytes = editorMmlBytes();
  downloadBlob(new Blob([bytes], { type: 'text/plain' }), name);
  log(`⬇ MMLをダウンロードしました: ${name}（Shift_JIS / CRLF, ${bytes.length} バイト）`);
});
// The editor MML plus exactly the samples the current song uses
// (the ● ones), as one store-format ZIP (src/zip-store.js).
wire('downloadBundle', 'click', () => {
  if (!ta.value.trim()) { log('⚠ ダウンロードするMMLがエディタにありません'); return; }
  const mmlName = editorFileName || 'song.mml';
  const entries = [{ name: mmlName, data: editorMmlBytes() }];
  const used = current ? usedSampleEntries(current.song, sampleStore) : [];
  for (const e of used) entries.push({ name: e.name, data: new Uint8Array(e.data) });
  const zip = createStoreZip(entries);
  const zipName = mmlName.replace(/\.[^.]*$/, '') + '-bundle.zip';
  downloadBlob(new Blob([zip], { type: 'application/zip' }), zipName);
  log(`⬇ MML＋使用PCMをダウンロードしました: ${zipName}（MML 1 件 + サンプル ${used.length} 件${used.length ? ': ' + used.map(e => e.name).join(', ') : ''}）`);
});

// ---------- playback ----------
async function ensureNode() {
  if (node) return;
  await ctx.audioWorklet.addModule('worklet.js?v=v20');
  node = new AudioWorkletNode(ctx, 'mmldrv-engine', { numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [2] });
  gainNode = ctx.createGain();
  gainNode.gain.value = $('vol').value / 100;
  node.connect(gainNode);
  gainNode.connect(ctx.destination);
  node.port.onmessage = (e) => {
    const d = e.data;
    if (d.type === 'ready' && current) current.totalSec = d.totalSec;
    if (d.type === 'progress' && current) {
      const total = current.totalSec || tickToSec(current.song, current.built.totalTicks);
      const tick = secToTick(current.song, Math.min(d.sec, total));
      $('status').textContent = '再生中…';
      $('pos').textContent = `${fmtSec(d.sec)} / ${fmtSec(total)}（tick ${tick} / ${current.built.totalTicks}）`;
      $('progFill').style.width = total > 0 ? Math.min(100, d.sec / total * 100) + '%' : '0%';
    }
    if (d.type === 'ended') {
      $('status').textContent = '終了';
      if (editorRemote) editorRemote.broadcastPlayState({ playing: false, ended: true });
    }
    if (d.type === 'looped') log('↩ ループしました');
    if (d.type === 'missing') log('⚠ サンプル未デコード: ' + d.file);
    if (d.type === 'note') log('ℹ ' + d.msg);
  };
}

// Playback entry points, shared by the on-page buttons and the
// pop-out remote (v15). startPlayback resolves with a small
// outcome object so a remote caller can be told the truth —
// including the autoplay-policy case: a remote 'play' arrives
// WITHOUT a user gesture on this page, so the AudioContext can
// stay 'suspended' (no sound) until the user clicks once on the
// main page. That state is reported, never hidden.
async function startPlayback() {
  if (!current) return { ok: false, error: '曲が読み込まれていません' };
  if (!ctx) ctx = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: 44100 });
  await ctx.resume();
  await ensureNode();
  if (!ensureNode.wasmBinary) {
    try { ensureNode.wasmBinary = await (await fetch('ymfm.wasm?v=v20')).arrayBuffer(); }
    catch { ensureNode.wasmBinary = null; }
  }
  if (!ensureNode.fmgenWasmBinary) {
    try { ensureNode.fmgenWasmBinary = await (await fetch('fmgen.wasm?v=v20')).arrayBuffer(); }
    catch { ensureNode.fmgenWasmBinary = null; }
  }
  node.port.postMessage({
    type: 'init',
    modules: current.built.modules,
    channels: workletChannels(current.song, current.built),
    setupOps: current.built.setupOps,
    tempoMap: current.built.tempoMap,
    totalTicks: current.built.totalTicks,
    samples: workletSamples(current.sampleData),
    missingSamples: current.missing,
    wasmBinary: ensureNode.wasmBinary || undefined,
    fmgenWasmBinary: ensureNode.fmgenWasmBinary || undefined,
    fmCore: ($('fmcore') && $('fmcore').value) || 'fmgen',
    neutralMix: current.source !== 'preset',
    moduleGains: userGainsForInit(),
  });
  node.port.postMessage({ type: 'play' });
  $('status').textContent = '再生中…';
  const audioState = ctx.state;
  if (audioState !== 'running')
    log('⚠ ブラウザの自動再生制限で音が出ていません（この画面を一度クリックすると再生されます）');
  if (editorRemote)
    editorRemote.broadcastPlayState({ playing: audioState === 'running', audioState });
  return { ok: true, playing: audioState === 'running', audioState };
}
function stopPlayback() {
  if (node) node.port.postMessage({ type: 'stop' });
  $('status').textContent = '停止';
  if (editorRemote) editorRemote.broadcastPlayState({ playing: false });
}
wire('play', 'click', () => { startPlayback(); });
wire('stop', 'click', () => { stopPlayback(); });
wire('vol', 'input', () => { if (gainNode) gainNode.gain.value = $('vol').value / 100; });

// ---------- WAV export (v17, user request 2026-12-24;
// v18: loop songs export as 2 loops + fade-out) ----------
// Render the loaded song offline (src/wav-export.js drives the
// real engine headlessly) and download it as a 16-bit WAV. The
// init message is the SAME one startPlayback sends — current
// module slider gains included, so the file carries the mix the
// user is hearing. Non-loop songs use the one-pass channel form
// (every channel to its own end) plus the release tail. A song
// whose channels loop at their own ¥ points would never end, so
// its export renders the REALTIME loop form for exactly two
// loops — the first pass plus one full loop body (from the
// earliest channel loop point to the song end) — and fades the
// last seconds out to zero (user proposal, 2026-12-24). The
// master volume slider is a monitoring control and is not baked
// in. Every outcome (start / done / failure) is stated in the
// log and the status line.
function exportFileBase() {
  let base = ((current && current.song && current.song.title) || '').trim()
    || (current ? current.name : '') || 'song';
  base = base.replace(/\.(mml|txt)$/i, '');
  base = base.replace(/[\\/:*?"<>|]/g, '_');
  base = [...base].map(ch => (ch.codePointAt(0) < 32 ? '_' : ch)).join('');
  base = base.replace(/\s+/g, ' ').trim().replace(/[. ]+$/, '');
  if (base.length > 100) base = base.slice(0, 100);
  return base || 'song';
}
let exportingWav = false;
// Generation guard (v19): the export module actually loaded must
// belong to this same edition. A namespace import is used on
// purpose — a stale wav-export.js (older content left on the
// server by a partial upload, or one held by a never-reloaded
// tab) simply lacks WAV_EXPORT_MODULE_VERSION, where a named
// import of it would fail the whole module graph at link time.
// In the v18 incident a stale export module silently rendered a
// one-pass file under a "2 loops" success log; from v19 the mix
// aborts the export with a loud message instead.
function wavExportStale() {
  return wavExportModule.WAV_EXPORT_MODULE_VERSION !== APP_VERSION
    || typeof wavExportModule.renderSongToWav !== 'function';
}
async function exportWavFile() {
  if (exportingWav) return;
  if (!current) { log('⚠ 書き出す曲が読み込まれていません'); return; }
  if (wavExportStale()) {
    log(`⚠ WAV書き出しを中止しました: 書き出しモジュールが古い版です（このページは ${APP_VERSION}、モジュールは ${wavExportModule.WAV_EXPORT_MODULE_VERSION || '不明'}）。このまま書き出すと正しい長さにならないため止めました。全ファイルをアップロードし直し、Ctrl+Shift+R で再読み込みしてください`);
    $('status').textContent = 'WAV書き出しを中止しました（モジュールの版が混ざっています）';
    return;
  }
  exportingWav = true;
  const btn = $('exportWav');
  if (btn) btn.disabled = true;
  try {
    // Same WASM byte cache as startPlayback (fetched here if
    // playback has not run yet); the engine cannot fetch inside
    // the worklet scope, and the offline renderer needs the bytes
    // in the init message just the same.
    if (!ensureNode.wasmBinary) {
      try { ensureNode.wasmBinary = await (await fetch('ymfm.wasm?v=v20')).arrayBuffer(); }
      catch { ensureNode.wasmBinary = null; }
    }
    if (!ensureNode.fmgenWasmBinary) {
      try { ensureNode.fmgenWasmBinary = await (await fetch('fmgen.wasm?v=v20')).arrayBuffer(); }
      catch { ensureNode.fmgenWasmBinary = null; }
    }
    const loopChans = current.song.channels.filter(
      c => c.loopTick !== null && c.loopTick !== undefined && c.totalTicks > c.loopTick);
    const hasLoop = loopChans.length > 0;
    // Two loops (v18): the first pass plus one more pass of the
    // loop body. The loop body starts at the earliest channel
    // loop point; its length in seconds comes from the tempo map,
    // and the engine renders its genuine per-channel loop form
    // for exactly that span. The fade-out covers the last
    // fadeSec of the span (see wav-export.js for the cap rule).
    let loopOpt = {};
    if (hasLoop) {
      const loopStartTick = Math.min(...loopChans.map(c => c.loopTick));
      const songSec = tickToSec(current.song, current.built.totalTicks);
      const spanSec = songSec - tickToSec(current.song, loopStartTick);
      const totalSec = songSec + spanSec;
      const fadeSec = wavExportModule.fadeSecondsFor(totalSec);
      loopOpt = { loops: true, maxSeconds: totalSec, fadeSeconds: fadeSec, expectedSec: totalSec };
      log(`💾 WAV書き出しを開始: ${current.name}（2ループ分＋末尾フェードアウト ${fadeSec.toFixed(1)} 秒、モジュール別ボリュームを反映／音量スライダーは含みません）`);
    } else {
      log(`💾 WAV書き出しを開始: ${current.name}（1パス分＋余韻、モジュール別ボリュームを反映／音量スライダーは含みません）`);
    }
    $('status').textContent = 'WAV書き出し中…';
    const result = await wavExportModule.renderSongToWav({
      init: {
        type: 'init',
        modules: current.built.modules,
        channels: workletChannels(current.song, current.built, { loops: loopOpt.loops === true }),
        setupOps: current.built.setupOps,
        tempoMap: current.built.tempoMap,
        totalTicks: current.built.totalTicks,
        samples: workletSamples(current.sampleData),
        missingSamples: current.missing,
        wasmBinary: ensureNode.wasmBinary || undefined,
        fmgenWasmBinary: ensureNode.fmgenWasmBinary || undefined,
        fmCore: ($('fmcore') && $('fmcore').value) || 'fmgen',
        neutralMix: current.source !== 'preset',
        moduleGains: userGainsForInit(),
      },
      maxSeconds: loopOpt.maxSeconds,
      fadeSeconds: loopOpt.fadeSeconds,
      onProgress: (r) => {
        $('progFill').style.width = Math.floor(r * 100) + '%';
        $('status').textContent = `WAV書き出し中… ${Math.floor(r * 100)}%`;
      },
    });
    const name = exportFileBase() + '.wav';
    downloadBlob(new Blob([result.bytes], { type: 'audio/wav' }), name);
    // Result sanity (v19): a loop export must actually BE the
    // budgeted 2-loop length. If the numbers disagree, say so
    // loudly instead of printing a success line over a short
    // file — that mismatch is how a stale module would show up.
    if (hasLoop && (result.twoLoops !== true || Math.abs(result.seconds - loopOpt.expectedSec) > 0.25)) {
      log(`⚠ WAVを書き出しましたが、長さが2ループ分の想定（${loopOpt.expectedSec.toFixed(1)} 秒）と違う ${result.seconds.toFixed(1)} 秒でした: ${name} — 古いモジュールが混ざっている可能性があります。全ファイルをアップロードし直し、Ctrl+Shift+R で再読み込みしてから書き出し直してください`);
      $('status').textContent = 'WAV書き出し完了（長さに警告あり）';
    } else {
      log(hasLoop
        ? `⬇ WAVを書き出しました: ${name}（${result.seconds.toFixed(1)} 秒＝2ループ分（1パス ${result.songSeconds.toFixed(1)} 秒）・末尾 ${result.fadeSeconds.toFixed(1)} 秒フェードアウト / 44.1kHz ステレオ 16bit / ${(result.bytes.length / 1024).toFixed(0)} KB / ピーク ${result.peak.toFixed(3)}）`
        : `⬇ WAVを書き出しました: ${name}（${result.seconds.toFixed(1)} 秒＝曲 ${result.songSeconds.toFixed(1)} 秒＋余韻 / 44.1kHz ステレオ 16bit / ${(result.bytes.length / 1024).toFixed(0)} KB / ピーク ${result.peak.toFixed(3)}）`);
      $('status').textContent = 'WAV書き出し完了';
    }
  } catch (e) {
    log('⚠ WAV書き出し失敗: ' + (e && e.message || e));
    $('status').textContent = 'WAV書き出しに失敗しました';
  } finally {
    exportingWav = false;
    if (btn) btn.disabled = false;
    $('progFill').style.width = '0%';
  }
}
wire('exportWav', 'click', () => { exportWavFile(); });

// Wiring report (v18): if any control's element was missing
// (stale/mixed page — see the wire() guard at the top), say so
// loudly and tell the user how to recover, instead of leaving
// the dead controls unexplained.
if (missingWiring.length) {
  const missing = [...new Set(missingWiring)].join(', ');
  log(`⚠ ページの要素が見つかりませんでした: ${missing} — 古いキャッシュのページと新しいスクリプトが混ざっている可能性があります。Ctrl+Shift+R で再読み込みしてください`);
  const st = $('status');
  if (st) st.textContent = 'ページの読み込みが不完全です（Ctrl+Shift+R で再読み込みしてください）';
}

// Generation report (v19): if the WAV-export module that was
// actually loaded belongs to another edition (stale content from
// a partial upload or an un-reloaded tab), say so at startup —
// not only when an export quietly comes out the wrong length.
if (wavExportStale()) {
  log(`⚠ WAV書き出しモジュールが古い版です（このページは ${APP_VERSION}、モジュールは ${wavExportModule.WAV_EXPORT_MODULE_VERSION || '不明'}）。全ファイルをアップロードし直し、Ctrl+Shift+R で再読み込みしてください`);
  const st = $('status');
  if (st) st.textContent = 'モジュールの版が混ざっています（Ctrl+Shift+R で再読み込みしてください）';
}

renderEditor();
if (!IS_POPUP) loadPresets(); // the pop-out is editor-only: no presets/playback
