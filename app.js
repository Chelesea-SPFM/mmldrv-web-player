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

import { tickToSec } from './compiler.js?v=v37';
import { compileSong, resolveSamples, workletChannels, workletSamples, classifyInputFile, usedSampleEntries } from './prepare.js?v=v37';
import { highlightText, markSelection } from './editor-highlight.js?v=v37';
import { findAllMatches, pickNextIndex, pickPrevIndex, replaceAllText, expandReplacement } from './editor-search.js?v=v37';
import { createEditorSync, editorChannelName } from './editor-sync.js?v=v37';
import { createEditorRemote, editorRemoteChannelName } from './editor-remote.js?v=v37';
import * as playerRemoteModule from './player-remote.js?v=v37';
import { APP_VERSION } from './version.js?v=v37';
import { mixGainsFor } from './mix-gains.js?v=v37';
import { extractZipEntries, inflateRawViaDecompressionStream } from './zip-extract.js?v=v37';
import { encodeSjis } from './sjis-encode.js?v=v37';
import { createStoreZip } from './zip-store.js?v=v37';
import { loadSongGains, saveSongGains, parseSavedGains } from './gain-store.js?v=v37';
import * as wavExportModule from './wav-export.js?v=v37';
import * as videoExportModule from './video-export.js?v=v37';
import * as followModule from './follow.js?v=v37';
import * as editorHighlightModule from './editor-highlight.js?v=v37';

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
// Pop-out player mode (v23): this same page, opened as
// index.html?player=popup by the main page's
// 「プレイヤーを別窓で開く」, boots as a player-console-only
// window (body.popupPlayer CSS shows only #playerPopupSection).
// The console there is a remote control + display for the main
// page (src/player-remote.js): the audio engine, the samples
// and the compiled song stay on the main page, exactly like the
// editor pop-out. This instance must never act as a main page
// itself — it creates neither the editor text sync (it has no
// editor to sync, and a synced-but-empty peer could answer an
// editor pop-out's hello with empty text) nor the editor remote
// executor (it must not answer editor commands).
const IS_PLAYER_POPUP = !IS_POPUP
  && new URLSearchParams(location.search).get('player') === 'popup';
if (IS_PLAYER_POPUP) {
  document.body.classList.add('popupPlayer');
  document.title = 'プレイヤー — WEB版MMLDRV';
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
  restoreUserBalances();
}
// ---------- FM/SSG balance (v30, YM2608 / YM2203 modules) ----------
// userBalanceDb: module number -> balance in dB, + = SSG side,
// - = FM side, range -24..+24 like the volume sliders. The centre
// (0 dB) is the DEFAULT the user asked for: it reproduces the
// pre-v30 sound exactly — the engine composes the slider as
// fm = 10^(-p/40), ssg = 10^(+p/40) around the module's existing
// staging (including HYDDRA's SSG trim), so at p = 0 both gains
// are 1 and the render is bit-identical (fingerprint unchanged).
// At the extremes each side moves ∓12 dB (a 24 dB FM:SSG ratio).
// Saved per song under the gain-store stable key + ':fmssg', the
// same mechanism as the volume sliders; the reset button returns
// every balance to the centre together with the volumes.
const userBalanceDb = {};
function saveUserBalances() {
  if (!gainStoreKey) return;
  try { saveSongGains(localStorage, gainStoreKey + ':fmssg', userBalanceDb); }
  catch { /* storage unavailable: session-only */ }
}
function restoreUserBalances() {
  for (const k of Object.keys(userBalanceDb)) delete userBalanceDb[k];
  if (!gainStoreKey) return;
  try { Object.assign(userBalanceDb, parseSavedGains(localStorage.getItem(gainStoreKey + ':fmssg'))); }
  catch { /* storage unavailable: start centred */ }
}
function balanceLin(mod) {
  const p = userBalanceDb[mod] || 0;
  return { fm: Math.pow(10, -p / 40), ssg: Math.pow(10, p / 40) };
}
function balancesForInit() {
  const out = {};
  if (!current) return out;
  for (const m of current.built.modules) {
    const b = balanceLin(m.module);
    if (b.fm !== 1 || b.ssg !== 1) out[m.module] = b;
  }
  return out;
}
function postModuleBalance(mod) {
  if (node) { const b = balanceLin(mod); node.port.postMessage({ type: 'moduleBalance', module: mod, fm: b.fm, ssg: b.ssg }); }
}
function postAllModuleBalances() {
  if (node && current) for (const m of current.built.modules) postModuleBalance(m.module);
}
const fmtBal = (p) => p === 0 ? '±0.0 dB' : p > 0 ? `SSG +${p.toFixed(1)} dB` : `FM +${(-p).toFixed(1)} dB`;
const dbToLin = (dbv) => Math.pow(10, dbv / 20);
const fmtDb = (dbv) => (dbv > 0 ? '+' : dbv < 0 ? '' : '±') + dbv.toFixed(1) + ' dB';
// Mute / solo (v21, from the approved UI proposal): session-only
// mixer state layered over the persisted dB offsets. A muted
// module — or one excluded by another module's solo — has an
// effective gain of 0 everywhere gains are consumed (live
// playback AND both exports, which read userGainsForInit).
const moduleMute = new Set();
const moduleSolo = new Set();
function effectiveGainLin(mod) {
  if (moduleMute.has(mod)) return 0;
  if (moduleSolo.size && !moduleSolo.has(mod)) return 0;
  return dbToLin(userGainDb[mod] || 0);
}
function userGainsForInit() {
  const out = {};
  if (!current) return out;
  for (const m of current.built.modules) {
    const eff = effectiveGainLin(m.module);
    if (eff !== 1) out[m.module] = eff;
  }
  return out;
}
function postModuleGain(mod) {
  if (node) node.port.postMessage({ type: 'moduleGain', module: mod, gain: effectiveGainLin(mod) });
}
function postAllModuleGains() {
  if (node && current) for (const m of current.built.modules) postModuleGain(m.module);
}
// Live row handles for the mixer (module number -> row parts),
// rebuilt by renderModuleGains on every load.
const moduleRows = new Map();
function meterBase(mod) {
  // The meter under each slider shows the module's effective gain
  // position (slider -24..+24 dB mapped to 0..1; silent = 0). The
  // visual loop modulates it with the live output level.
  if (effectiveGainLin(mod) === 0) return 0;
  return Math.max(0, Math.min(1, ((userGainDb[mod] || 0) + 24) / 48));
}
function refreshMixerStates() {
  for (const [mod, r] of moduleRows) {
    r.row.classList.toggle('muted', effectiveGainLin(mod) === 0);
    r.mBtn.classList.toggle('mute-on', moduleMute.has(mod));
    r.sBtn.classList.toggle('solo-on', moduleSolo.has(mod));
    r.meterFill.style.width = (meterBase(mod) * 100).toFixed(1) + '%';
  }
}
function renderModuleGains() {
  const box = $('moduleGains');
  moduleRows.clear();
  if (!current) {
    box.innerHTML = '<span class="note">曲を読み込むとモジュールごとに調整できます</span>';
    return;
  }
  if (!current.built.modules.length) {
    // A song whose modules are ALL unsupported chips (e.g. only
    // |M1 SCC): built.modules is empty, so there is nothing to
    // mix. Say so explicitly — up to v20 this left the box blank,
    // which read as the PREVIOUS song's sliders still being on
    // screen (field report on the v20 live check).
    box.innerHTML = '<span class="note">再生対応モジュールがありません（未対応チップのみの曲です）</span>';
    return;
  }
  // Base staging actually in effect for this load (display only).
  const staging = current.source === 'preset' ? mixGainsFor(current.built.modules) : null;
  box.innerHTML = '';
  for (const m of current.built.modules) {
    const base = staging ? (staging.get(m.module) ?? 1) : 1;
    const row = document.createElement('div');
    row.className = 'mgain';
    const name = document.createElement('span');
    name.className = 'mgain-name';
    name.textContent = `M${m.module} ${m.chip}`;
    const slider = document.createElement('input');
    slider.type = 'range';
    slider.min = '-24'; slider.max = '24'; slider.step = '0.5';
    slider.value = String(userGainDb[m.module] || 0);
    const val = document.createElement('span');
    val.className = 'mgain-val';
    val.textContent = fmtDb(userGainDb[m.module] || 0);
    const mBtn = document.createElement('button');
    mBtn.className = 'msbtn'; mBtn.textContent = 'M'; mBtn.title = 'ミュート';
    const sBtn = document.createElement('button');
    sBtn.className = 'msbtn'; sBtn.textContent = 'S'; sBtn.title = 'ソロ';
    const baseEl = document.createElement('span');
    baseEl.className = 'mgain-base note';
    baseEl.textContent = `基準 ${current.source === 'preset' ? fmtDb(20 * Math.log10(base)) : '等倍'}`;
    const meter = document.createElement('div');
    meter.className = 'mgain-meter';
    const meterFill = document.createElement('i');
    meter.appendChild(meterFill);
    row.appendChild(name); row.appendChild(slider); row.appendChild(val);
    row.appendChild(mBtn); row.appendChild(sBtn);
    row.appendChild(baseEl); row.appendChild(meter);
    slider.addEventListener('input', () => {
      userGainDb[m.module] = parseFloat(slider.value);
      val.textContent = fmtDb(userGainDb[m.module]);
      saveUserGains();
      postModuleGain(m.module); // live: reaches the worklet mixer immediately
      refreshMixerStates();
    });
    mBtn.addEventListener('click', () => {
      if (moduleMute.has(m.module)) moduleMute.delete(m.module); else moduleMute.add(m.module);
      refreshMixerStates();
      postAllModuleGains();
    });
    sBtn.addEventListener('click', () => {
      if (moduleSolo.has(m.module)) moduleSolo.delete(m.module); else moduleSolo.add(m.module);
      refreshMixerStates();
      postAllModuleGains();
    });
    moduleRows.set(m.module, { row, slider, val, meterFill, mBtn, sBtn });
    box.appendChild(row);
    // FM/SSG balance row (v30): YM2608 / YM2203 modules only.
    // Centre = the current sound (default); drag toward SSG or FM
    // to rebalance the two sections (see userBalanceDb above).
    if (m.chip === 'YM2608' || m.chip === 'YM2203') {
      const brow = document.createElement('div');
      brow.className = 'mgain mgbal';
      const bname = document.createElement('span');
      bname.className = 'mgain-name';
      bname.textContent = 'FM/SSG';
      const bslider = document.createElement('input');
      bslider.type = 'range';
      bslider.min = '-24'; bslider.max = '24'; bslider.step = '0.5';
      bslider.value = String(userBalanceDb[m.module] || 0);
      bslider.title = 'FMとSSGのバランス（中央＝現在の音）';
      const bval = document.createElement('span');
      bval.className = 'mgain-val';
      bval.textContent = fmtBal(userBalanceDb[m.module] || 0);
      const bbase = document.createElement('span');
      bbase.className = 'mgain-base note';
      bbase.textContent = 'FM寄り ← → SSG寄り';
      brow.appendChild(bname); brow.appendChild(bslider); brow.appendChild(bval); brow.appendChild(bbase);
      bslider.addEventListener('input', () => {
        userBalanceDb[m.module] = parseFloat(bslider.value);
        bval.textContent = fmtBal(userBalanceDb[m.module]);
        saveUserBalances();
        postModuleBalance(m.module); // live: reaches the core immediately
      });
      box.appendChild(brow);
    }
  }
  refreshMixerStates();
}
wire('resetGains', 'click', () => {
  for (const k of Object.keys(userGainDb)) delete userGainDb[k];
  for (const k of Object.keys(userBalanceDb)) delete userBalanceDb[k];
  moduleMute.clear();
  moduleSolo.clear();
  saveUserGains(); // forgets this song's saved balance too
  saveUserBalances(); // FM/SSG balances return to the centre (default)
  renderModuleGains();
  postAllModuleGains();
  postAllModuleBalances();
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
  let hl = markSelection(highlightText(ta.value), ta.selectionStart ?? 0, ta.selectionEnd ?? 0);
  // Play-along follow ranges (v27) paint on the same backdrop,
  // under the selection logic's flags (markRanges preserves sel).
  if (followRanges.length && typeof editorHighlightModule.markRanges === 'function')
    hl = editorHighlightModule.markRanges(hl, followRanges);
  gutterInnerEl.innerHTML = lines.map((_, i) => `<div class="gnum">${i + 1}</div>`).join('');
  backdropCodeEl.innerHTML = hl.map(segs =>
    '<div class="bl">' + segs.map(s => {
      const cls = [s.cls ? `tk-${s.cls}` : '', s.sel ? 'ed-sel' : '', s.play ? 'ed-play' : ''].filter(Boolean).join(' ');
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
// ---------- play-along follow (v27) ----------
// While a song plays, the source ranges of the notes sounding
// right now are painted on the editor backdrop (.ed-play) and the
// editor scrolls to keep the first sounding line in view. The
// position -> ranges maths lives in src/follow.js (pure); the
// compiler records the note spans. Follow is active only while
// the editor still holds the exact text that was loaded — any
// edit suspends it (positions would shift) until the next load.
// Generation guard (v19 pattern): a namespace import, so a stale
// follow.js degrades to a warning + no follow instead of failing
// the module graph at link time.
function followStale() {
  return followModule.FOLLOW_MODULE_VERSION !== APP_VERSION
    || typeof followModule.buildFollowIndex !== 'function'
    || typeof followModule.followRangesAt !== 'function'
    || typeof followModule.createFollowTracker !== 'function'
    || typeof editorHighlightModule.markRanges !== 'function';
}
let followIndex = null;     // follow.js index of the loaded song (main page)
let followTracker = null;   // follow.js anchor tracker (v29)
let followEditorText = null; // ta.value snapshot the index was built against
let followRanges = [];      // currently painted [start, end) ranges
let followKey = '';         // signature of followRanges (change detection)
// Manual-scroll suspension of the follow auto-scroll (v33, user
// request: 「追いかけ中にMMLスクロールさせると強制的に追いかけ
// 範囲にもどされるのがウザイ」). While playing, a MANUAL scroll
// of the editor (wheel / touch / scrollbar / scroll keys) turns
// the AUTO-SCROLL off — the note highlights keep painting — until
// the user clicks the 「追っかけ再生」 toggle, which resumes from
// the current playback position. Programmatic scrolls (the
// follow's own, error-line goto) are told apart from the user's
// by the value+time marker recorded in noteProgrammaticScroll():
// a 'scroll' event whose scrollTop matches the last programmatic
// set (read back after clamping) is ours; anything else is the
// user's. The wheel/touch listeners catch the gesture itself, so
// suspension lands before the next follow tick can scroll back.
let followScrollSuspended = false;
let progScrollTop = null;
let progScrollAt = 0;
function noteProgrammaticScroll() {
  progScrollTop = ta.scrollTop; // read back: the browser clamps
  progScrollAt = performance.now();
}
function renderFollowScrollState() {
  const ind = $('followSuspended');
  if (ind) ind.style.display = followScrollSuspended ? '' : 'none';
  const tgl = $('followToggle');
  const lab = tgl && tgl.closest ? tgl.closest('label') : null;
  if (lab) lab.classList.toggle('suspended', followScrollSuspended);
}
function suspendFollowScroll() {
  if (followScrollSuspended || !followWanted()) return;
  // Only a live follow session can be suspended: the main page
  // needs its index and a running visual loop, the pop-out a
  // playing hub state.
  if (IS_POPUP) { if (!popupFollowState || !popupFollowState.playing) return; }
  else if (!followIndex || !vis.playing) return;
  followScrollSuspended = true;
  renderFollowScrollState();
}
function resumeFollowScroll() {
  if (!followScrollSuspended) return;
  followScrollSuspended = false;
  renderFollowScrollState();
  // Force the next follow update to repaint and scroll to the
  // anchor at the CURRENT playback position.
  followKey = '';
}
function clearFollowScrollSuspension() {
  if (!followScrollSuspended) return;
  followScrollSuspended = false;
  renderFollowScrollState();
}
function followWanted() {
  if (followStale()) return false;
  const tgl = $('followToggle');
  return !tgl || tgl.checked;
}
// The follow-target selector next to the toggle (v29, user
// request: 「追従はどこがメインで追いかけるか指定できる方が
// いい」): '' = 自動 (the tracker's sticky primary channel),
// otherwise a 'module:ch' key whose channel the scroll anchors
// to. Read live on every update, so switching takes effect at
// once; a selection the loaded song does not have is reset to
// 自動 when the options are rebuilt on load.
function followTargetValue() {
  const sel = $('followTarget');
  return sel && sel.value ? sel.value : null;
}
function renderFollowTargetOptions(index) {
  const sel = $('followTarget');
  if (!sel) return;
  const prev = sel.value;
  const opts = index && typeof followModule.followChannelOptions === 'function'
    ? followModule.followChannelOptions(index) : [];
  sel.innerHTML = '<option value="">自動</option>'
    + opts.map(o => `<option value="${o.key}">${o.label}</option>`).join('');
  sel.value = opts.some(o => o.key === prev) ? prev : '';
}
// anchorLine (v29) is the line the auto-scroll keeps in view —
// the follow TARGET's note, not the smallest sounding line (the
// v27/v28 rule: on dense songs it parked the view on long-held
// notes far from the current onsets; see follow.js). A null
// anchor (target resting / auto primary in its grace) paints
// the ranges but does not scroll.
function setFollowRanges(ranges, anchorLine) {
  // The anchor is part of the signature: it can move between two
  // already-painted ranges (the auto primary is re-picked after
  // a rest while other channels' long notes keep the range set
  // unchanged), and that move must still scroll.
  const key = ranges.map(r => r[0] + '-' + r[1]).join(',') + '|' + (anchorLine || '');
  if (key === followKey) return;
  followKey = key;
  followRanges = ranges;
  queueRenderEditor();
  // v33: while the user has suspended the auto-scroll with a
  // manual scroll, the ranges still paint but the view stays put.
  if (ranges.length && anchorLine && !followScrollSuspended) scrollEditorToLine(anchorLine);
}
// Keep a 1-based line visible: no scroll while it is on screen;
// when it leaves the view, bring it to about a third from the
// top (the least jump that keeps the following lines in view).
function scrollEditorToLine(line1) {
  const lh = edFontPx * 1.5; // --edlh is calc(var(--edfs) * 1.5)
  const top = (line1 - 1) * lh;
  const viewTop = ta.scrollTop, viewBottom = viewTop + ta.clientHeight;
  if (top >= viewTop && top + lh <= viewBottom) return;
  ta.scrollTop = Math.max(0, top - ta.clientHeight / 3);
  noteProgrammaticScroll(); // v33: this scroll is ours, not the user's
  syncEditorScroll();
}
// Main page driver: called from the rAF visual loop with the
// same progress-local tick the channel monitor uses.
function updateFollow(tick, loops) {
  if (!followIndex || !followWanted() || ta.value !== followEditorText) {
    if (followKey) setFollowRanges([], null);
    return;
  }
  if (followTracker) {
    const r = followTracker.rangesAt(tick, loops, followTargetValue());
    setFollowRanges(r.ranges, r.anchorLine);
  } else {
    // Tracker unavailable (mixed-generation page): the v28
    // behaviour is better than no follow at all.
    const r = followModule.followRangesAt(followIndex, tick, loops);
    setFollowRanges(r.ranges, r.firstLine);
  }
}
// Editor pop-out driver (v27): the pop-out has no engine, so it
// rides the player pop-out protocol (src/player-remote.js) — the
// hub's state broadcasts say WHICH song is playing and its ticks
// carry the position (tick + loopCount). The pop-out compiles
// its own (synced) editor text locally, purely for positions,
// and follows only when that compile's totalTicks matches the
// hub's song — a different or half-edited text never lights up.
// Compiles are cached per text and deferred until the text has
// been stable for a moment, so typing never recompiles per tick.
let followRemote = null;    // player-protocol listener (editor pop-out only)
let popupFollowState = null;
let popupFollowText = null;
let popupFollowIndex = null;
let popupFollowTracker = null; // v29 anchor tracker for the pop-out's index
let popupFollowEditAt = 0;
function popupIndexFor(text) {
  if (popupFollowText === text) return popupFollowIndex;
  if (performance.now() - popupFollowEditAt < 600) return null; // let typing settle
  popupFollowText = text;
  popupFollowIndex = null;
  popupFollowTracker = null;
  if (followStale()) return null;
  try {
    const compiled = compileSong(text);
    popupFollowIndex = followModule.buildFollowIndex(compiled.song, compiled.built, text, text);
    if (popupFollowIndex && typeof followModule.createFollowTracker === 'function')
      popupFollowTracker = followModule.createFollowTracker(popupFollowIndex);
  } catch { popupFollowIndex = null; popupFollowTracker = null; }
  renderFollowTargetOptions(popupFollowIndex);
  return popupFollowIndex;
}
function onPopupFollowState(state) {
  popupFollowState = state;
  // v29: the hub's state carries its master volume — a pop-out
  // opened later starts from the hub's value, not from 100%.
  if (state && typeof state.masterVol === 'number') applyMasterVolume(state.masterVol);
  if (!state || !state.playing) {
    setFollowRanges([], null);
    clearFollowScrollSuspension(); // v33: a fresh play follows again
    if (popupFollowTracker) popupFollowTracker.reset();
  }
}
function onPopupFollowTick(msg) {
  const st = popupFollowState;
  if (!st || !st.playing || !st.song || !followWanted()) {
    if (followKey) setFollowRanges([], null);
    return;
  }
  const idx = popupIndexFor(ta.value);
  if (!idx || idx.totalTicks !== st.song.totalTicks) {
    if (followKey) setFollowRanges([], null);
    return;
  }
  if (popupFollowTracker) {
    const r = popupFollowTracker.rangesAt(msg.tick | 0, msg.loopCount | 0, followTargetValue());
    setFollowRanges(r.ranges, r.anchorLine);
  } else {
    const r = followModule.followRangesAt(idx, msg.tick | 0, msg.loopCount | 0);
    setFollowRanges(r.ranges, r.firstLine);
  }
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
  noteProgrammaticScroll(); // v33: error-line goto is not a manual scroll
  edCaretLine = target;
  applyEditorMarks();
  syncEditorScroll();
}
ta.addEventListener('scroll', syncEditorScroll);
// Manual-scroll detection for the follow auto-scroll (v33): a
// 'scroll' event that does not match the last programmatic set
// (value + recency) is the user taking the view over — wheel,
// touch drag, scrollbar drag and scroll keys all land here, and
// the wheel/touch listeners below suspend at gesture time so the
// follow cannot yank the view back before the event arrives.
ta.addEventListener('scroll', () => {
  if (followScrollSuspended) return;
  if (progScrollTop !== null && performance.now() - progScrollAt < 250
    && Math.abs(ta.scrollTop - progScrollTop) <= 2) return; // our own scroll
  suspendFollowScroll();
});
ta.addEventListener('wheel', suspendFollowScroll, { passive: true });
ta.addEventListener('touchmove', suspendFollowScroll, { passive: true });
ta.addEventListener('input', () => {
  popupFollowEditAt = performance.now(); // v27: pop-out follow recompiles only after edits settle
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
  popupFollowEditAt = performance.now(); // v27: see the input listener
  const caret = Math.min(ta.selectionStart, s.text.length);
  ta.value = s.text;
  try { ta.setSelectionRange(caret, caret); } catch { /* popup not focused etc. */ }
  if (edErrorLine !== null || edIssueLines.size) { edErrorLine = null; edIssueLines = new Set(); }
  searchIndex = -1;
  if (findPanelEl.style.display !== 'none') refreshSearchCount();
  renderEditor();
}
try {
  if (typeof BroadcastChannel !== 'undefined' && !IS_PLAYER_POPUP) {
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
wire('followToggle', 'click', (e) => {
  // v33: while the auto-scroll is suspended by a manual scroll,
  // clicking the toggle RESUMES following at the current playback
  // position instead of switching follow off — the checkbox
  // stays checked (preventDefault cancels the toggle).
  if (followScrollSuspended) { e.preventDefault(); resumeFollowScroll(); }
});
wire('followToggle', 'change', () => {
  // v27: turning follow off clears the painted ranges at once;
  // turning it back on resumes from the next visual-loop tick.
  if (!followWanted()) { clearFollowScrollSuspension(); setFollowRanges([], null); }
});
wire('followTarget', 'change', () => {
  // v29: switching the follow target re-picks the trackers'
  // anchor from the next update; the signature reset makes that
  // update repaint (and scroll) even if the ranges are unchanged.
  if (followTracker) followTracker.reset();
  if (popupFollowTracker) popupFollowTracker.reset();
  followKey = '';
});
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
  if (typeof BroadcastChannel !== 'undefined' && !IS_PLAYER_POPUP) {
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

// ---------- pop-out player console (2026-12-25; v23) ----------
// The v21 console (cover / spectrum / channel monitor / big
// seek bar) made the main page very tall, so v23 moves it into
// a pop-out window — the same ?param=popup page-instance design
// as the editor (v14/v15), over its own BroadcastChannel
// protocol (src/player-remote.js; channel mmldrv-player:<ver>,
// separate from both editor channels). The main page is the
// hub: it owns the engine and broadcasts state. The pop-out is
// a remote control + display: its 再生 / 停止 buttons send
// commands (no MML text — the main page acts on the song IT has
// loaded), and its cover / spectrum / seek bar / monitor render
// from the hub's state broadcasts. No DOM moves between
// windows, and opening is a single window.open in the click
// handler with every outcome logged (the v13 lessons).
let playerRemote = null; // hub (main page) or controller (player pop-out)
let lastPosSec = 0;      // last worklet-reported playback position (s)
// Generation guard, same pattern as the WAV/video ones (v19):
// a namespace import, so a stale player-remote module degrades
// to a warning + disabled pop-out instead of failing the whole
// module graph at link time.
function playerRemoteStale() {
  return playerRemoteModule.PLAYER_REMOTE_MODULE_VERSION !== APP_VERSION
    || typeof playerRemoteModule.createPlayerRemote !== 'function';
}
function currentTotalSec() {
  return current ? (current.totalSec || tickToSec(current.song, current.built.totalTicks)) : 0;
}
// Full state for the pop-out console. Kept small: song identity,
// module list, channel layout (for the monitor grid), loop
// region and totals — never audio data or MML text.
function buildPlayerState(extra = {}) {
  const st = {
    playing: vis.playing,
    audioState: ctx ? ctx.state : 'none',
    loopCount: loopCounter, sec: lastPosSec, tick: 0, at: Date.now(),
    // v29: the hub's master volume rides the full state, so a
    // window opened later starts from the hub's value.
    masterVol: masterVolume(),
    song: null, ...extra,
  };
  if (!current) return st;
  const total = currentTotalSec();
  const sec = vis.playing ? Math.min(visSec(), total) : lastPosSec;
  st.sec = sec;
  st.tick = secToTick(current.song, Math.min(sec, total));
  const budget = songLoopBudget(1, false);
  st.song = {
    name: current.name,
    title: current.song.title || '',
    totalTicks: current.built.totalTicks,
    totalSec: total,
    usedCh: current.built.channelOps.length,
    totalCh: current.song.channels.length,
    tempo: (current.song.tempoMap && current.song.tempoMap.length) ? current.song.tempoMap[0].tempo : null,
    modules: current.built.modules.map(m => ({ module: m.module, chip: m.chip })),
    channels: monitorTimeline.map(t => ({ module: t.module, ch: t.ch, pcm: !!t.pcm })),
    loopStartTick: budget && budget.hasLoop ? budget.loopStartTick : null,
    loopStartSec: budget && budget.hasLoop ? tickToSec(current.song, budget.loopStartTick) : null,
  };
  return st;
}
function broadcastPlayerState(extra) {
  if (playerRemote && !IS_PLAYER_POPUP) playerRemote.broadcastState(buildPlayerState(extra));
}
// Light periodic state while playing (~10 Hz): position + 32
// thinned spectrum bands (the analyser's 64 halved by peak) +
// per-channel activity (0=off / 1=on / 2=hot). The pop-out
// interpolates the position locally between ticks, so the seek
// bar stays smooth at this rate and the messages stay small.
//
// v25 — the tick has THREE drivers, because the first alone
// starved on iPad (user report 2026-12-25: プレイヤー別窓で
// スペクトラムが動かない):
//   1. the rAF visual loop below (smooth ~10 Hz while the main
//      page is visible — the desktop case, unchanged);
//   2. the AudioWorklet 'progress' handler (message events are
//      delivered to a HIDDEN page; rAF is not — on iPad the
//      user watches the pop-out tab while the main page sits
//      hidden, so driver 1 never ran and no tick ever left);
//   3. a plain setInterval safety net started with playback
//      (hidden-page timers throttle to ~1 Hz in Safari but
//      never fully stop, so the stream degrades, never dies).
// On top of those, the pop-out itself PULLS ticks with
// 'sample' requests (player-remote.js) from its own visible
// render loop, and this function answers them promptly via
// the fromSample path. Position comes from visSec(), which
// extrapolates on performance.now() from the last worklet
// progress rebase, so it stays true while hidden; the analyser
// snapshot is read at answer time from the still-running audio
// graph, so the bands are fresh, not replayed.
let lastPlayerTickAt = 0;
function maybeBroadcastPlayerTick(fromSample = false) {
  if (!playerRemote || IS_PLAYER_POPUP || !vis.playing || !current) return;
  const now = performance.now();
  // Regular cadence ~10 Hz; a sample request is floored lower
  // (40 ms) so the answer feels immediate, while several
  // pop-outs sampling at once still cannot flood the channel.
  if (now - lastPlayerTickAt < (fromSample ? 40 : 100)) return;
  lastPlayerTickAt = now;
  const total = currentTotalSec();
  const sec = Math.min(visSec(), total);
  const tick = secToTick(current.song, sec);
  const b64 = analyserBands();
  const bands = [];
  for (let i = 0; i < 32; i++) bands.push(Math.round(Math.max(b64[i * 2], b64[i * 2 + 1]) * 255));
  const chanStates = (monitorTimeline.length && typeof videoExportModule.channelStatesAt === 'function')
    ? videoExportModule.channelStatesAt(monitorTimeline, tick).map(s => (s.on ? (s.hot ? 2 : 1) : 0))
    : [];
  playerRemote.broadcastTick({
    playing: true, sec, tick, at: Date.now(), bands, chanStates, loopCount: loopCounter,
  });
}
// v25 driver 3: the interval safety net (see the driver list
// above maybeBroadcastPlayerTick). Started/stopped with the
// visuals so it exists exactly while playing.
let playerTickTimer = 0;
function startPlayerTickTimer() {
  stopPlayerTickTimer();
  playerTickTimer = setInterval(() => maybeBroadcastPlayerTick(), 500);
}
function stopPlayerTickTimer() {
  if (playerTickTimer) { clearInterval(playerTickTimer); playerTickTimer = 0; }
}
// Hub side: execute a command from the player pop-out.
async function executePlayerCommand(cmd) {
  if (cmd === 'play') {
    if (!current) return { ok: false, error: '曲が読み込まれていません' };
    log('🖥 プレイヤー別窓からの指令で再生します');
    return startPlayback();
  }
  if (cmd === 'stop') {
    log('🖥 プレイヤー別窓からの指令で停止します');
    stopPlayback();
    return { ok: true, playing: false };
  }
  return { ok: false, error: `未知の指令です: ${cmd}` };
}
wire('popoutPlayer', 'click', () => {
  if (IS_POPUP || IS_PLAYER_POPUP) return; // hidden in pop-out modes; never nest
  let w = null;
  try {
    const url = new URL(location.href);
    url.search = '?player=popup';
    // Directly inside the user gesture, fresh '_blank' target on
    // every click: no named-window reuse, no state to go stale.
    w = window.open(url.href, '_blank', 'width=980,height=680');
  } catch { w = null; }
  if (w) {
    log('ℹ プレイヤーを別窓で開きました（再生・停止はメイン画面へ指令を送ります。音はメイン画面から出ます）');
    $('status').textContent = 'プレイヤーを別窓で開きました';
    try { w.focus(); } catch { /* best effort */ }
  } else {
    log('⚠ 別窓を開けませんでした（ポップアップがブロックされた可能性があります）');
    $('status').textContent = '別窓を開けませんでした';
  }
});

// ----- pop-out side: console rendering from the broadcasts ---
let ppSong = null;        // song info from the last full state
let ppPlaying = false;
let ppEnded = false;
let ppSec = 0, ppAt = 0;  // last reported position + its wall-clock time
let ppTick = 0;           // last reported tick (exact, from the hub)
let ppTotalSec = 0;
let ppBands = null;       // last 32-band spectrum (0..255 ints)
let ppChanStates = null;  // last per-channel activity (0/1/2)
let ppTickAt = 0;         // Date.now() when the last tick arrived (v25)
let ppBandsShown = new Float32Array(32); // decayed spectrum display values (v25)
let ppLastSampleAt = 0;   // last 'sample' pull, performance.now() basis (v25)
let ppCells = [];
let ppLoopCount = 0;
function setPpStatus(text) {
  const el = $('ppStatus');
  if (el) el.textContent = text;
}
function setPpStateLabel(playing) {
  const el = $('ppState');
  if (el) el.textContent = playing ? 'PLAYING' : 'STOPPED';
  const w = $('ppStateWrap');
  if (w) w.classList.toggle('playing', !!playing);
}
function renderPpButtons() {
  const p = $('ppPlay'), s = $('ppStop');
  if (!p || !s) return;
  p.disabled = !ppSong || ppPlaying;
  s.disabled = !ppPlaying;
}
function renderPpSong() {
  const fn = $('ppFileName'), ti = $('ppTitle'), me = $('ppMeta'), ch = $('ppChips');
  const loopEl = $('ppSeekLoop'), markEl = $('ppSeekMark'), mon = $('ppMonitor');
  ppCells = [];
  if (!ppSong) {
    if (fn) fn.textContent = 'NO SONG LOADED';
    if (ti) ti.textContent = 'WEB版MMLDRV プレイヤー';
    if (me) me.textContent = 'メイン画面で曲を読み込むと、ここに曲情報が表示されます。再生・停止はメイン画面へ指令を送り、音はメイン画面から出ます。';
    if (ch) ch.innerHTML = '';
    if (loopEl) loopEl.style.display = 'none';
    if (markEl) markEl.style.display = 'none';
    if (mon) mon.innerHTML = '<span class="note">メイン画面で曲を読み込むと発音モニターが出ます</span>';
    const pos = $('ppPos');
    if (pos) pos.textContent = '0:00.0 / 0:00.0（tick 0 / 0）';
    const bt = $('ppBarTick');
    if (bt) bt.textContent = 'BAR 001 · TICK 0';
    return;
  }
  if (fn) fn.textContent = ppSong.name;
  if (ti) ti.textContent = ppSong.title || ppSong.name;
  if (me) me.textContent =
    `${ppSong.usedCh}ch 使用（全${ppSong.totalCh}ch）${ppSong.tempo ? ` · テンポ ${ppSong.tempo}` : ''} · ${ppSong.totalTicks.toLocaleString()} tick`;
  if (ch) {
    let chips = ppSong.modules.map(m => `<span class="tchip">M${m.module} <b>${m.chip}</b></span>`).join('');
    if (ppSong.loopStartSec != null)
      chips += `<span class="tchip">LOOP <b>${fmtSec(ppSong.loopStartSec)}</b></span>`;
    ch.innerHTML = chips;
  }
  if (loopEl && markEl) {
    if (ppSong.loopStartTick != null && ppSong.totalTicks > 0) {
      const from = ppSong.loopStartTick / ppSong.totalTicks * 100;
      loopEl.style.display = 'block';
      loopEl.style.left = from + '%';
      loopEl.style.width = (100 - from) + '%';
      markEl.style.display = 'block';
      markEl.style.left = from + '%';
    } else {
      loopEl.style.display = 'none';
      markEl.style.display = 'none';
    }
  }
  if (mon) {
    mon.innerHTML = '';
    if (!ppSong.channels.length) {
      mon.innerHTML = '<span class="note">発音モニター対象のチャンネルがありません</span>';
    } else {
      for (const t of ppSong.channels) {
        const d = document.createElement('div');
        d.className = 'chcell' + (t.pcm ? ' pcm' : '');
        d.title = `M${t.module} ch${t.ch}`;
        mon.appendChild(d);
        ppCells.push(d);
      }
    }
  }
}
function onPlayerRemoteState(state, kind) {
  if (kind === 'tick') {
    if (!ppSong) return; // ticks only make sense with a song
    ppPlaying = !!state.playing;
    ppSec = state.sec || 0;
    ppAt = state.at || Date.now();
    ppTick = state.tick || 0;
    ppTickAt = Date.now(); // freshness clock for the v25 decay/staleness rules
    if (Array.isArray(state.bands)) ppBands = state.bands;
    if (Array.isArray(state.chanStates)) ppChanStates = state.chanStates;
    if (typeof state.loopCount === 'number') ppLoopCount = state.loopCount;
    renderPpButtons();
    return;
  }
  // Full state: song info + play state (load / play / stop /
  // end / hello reply).
  ppSong = state.song || null;
  ppPlaying = !!state.playing;
  ppEnded = !!state.ended;
  ppSec = state.sec || 0;
  ppAt = state.at || Date.now();
  ppTick = state.tick || 0;
  ppTotalSec = ppSong ? (ppSong.totalSec || 0) : 0;
  if (typeof state.loopCount === 'number') ppLoopCount = state.loopCount;
  // v29: the hub's master volume rides the full state — the
  // pop-out's own volume control starts from the hub's value.
  if (typeof state.masterVol === 'number') applyMasterVolume(state.masterVol);
  if (!ppPlaying) { ppBands = null; ppChanStates = null; ppBandsShown.fill(0); }
  renderPpSong();
  renderPpButtons();
  setPpStateLabel(ppPlaying);
  if (ppPlaying) setPpStatus('▶ メイン画面で再生中です');
  else if (ppEnded) setPpStatus('メイン画面で再生が終了しました');
  else if (state.audioState && state.audioState !== 'running' && state.audioState !== 'none')
    setPpStatus('⚠ メイン画面の自動再生制限で音が出ていません（メイン画面を一度クリックしてから、もう一度再生してください）');
  else setPpStatus('メイン画面と接続しています');
}
function ppDisplaySec() {
  if (!ppPlaying) return ppSec;
  // Interpolate from the last report using the shared wall
  // clock (the hub stamps `at` with Date.now()); cap the drift
  // so a stalled hub never runs the bar away on its own.
  const drift = Math.min(1, Math.max(0, (Date.now() - ppAt) / 1000));
  return ppTotalSec > 0 ? Math.min(ppSec + drift, ppTotalSec) : ppSec + drift;
}
function drawPpSpectrum() {
  const g = canvasCtx('ppSpectrum');
  if (!g) return;
  const W = 880, H = 296;
  g.fillStyle = '#070a0f';
  g.fillRect(0, 0, W, H);
  g.strokeStyle = 'rgba(255,255,255,0.05)';
  for (let q = 1; q < 4; q++) {
    const y = H * q / 4;
    g.beginPath(); g.moveTo(0, y); g.lineTo(W, y); g.stroke();
  }
  const grad = g.createLinearGradient(0, H, 0, 0);
  grad.addColorStop(0, '#0e7d72');
  grad.addColorStop(0.65, '#2fe6cf');
  grad.addColorStop(1, '#ffb454');
  g.fillStyle = grad;
  // v25 display smoothing: bars attack instantly to the newest
  // tick values and sag gently between ticks (×0.97 per frame),
  // so a ~7-10 Hz feed reads as a living analyser instead of
  // steps. When no tick has arrived for over ~1.2 s the target
  // becomes zero — the bars fall away and rest flat. Starved
  // data is shown as starved: never frozen mid-air (the iPad
  // bug's visible symptom) and never invented.
  const fresh = ppBands && (Date.now() - ppTickAt) <= 1200;
  const n = 32, bw = W / n;
  for (let b = 0; b < n; b++) {
    const target = fresh ? (ppBands[b] || 0) : 0;
    const shown = ppBandsShown[b];
    ppBandsShown[b] = target >= shown ? target : shown * 0.97;
    const v = ppBandsShown[b] / 255;
    const h = Math.max(3, v * H * 0.96);
    g.fillRect(b * bw + bw * 0.18, H - h, bw * 0.64, h);
  }
}
function ppRenderFrame() {
  if (!IS_PLAYER_POPUP) return;
  // v25: while playing, PULL a fresh tick ~7x/s. This loop is
  // the visible page's rAF — on iPad the pop-out is the
  // foreground tab while the main page sits hidden, where its
  // own rAF-driven tick driver never runs (the v23 starvation).
  // The hub answers from its BroadcastChannel message handler,
  // which a hidden page still services, so the stream now flows
  // at the pop-out's pace instead of the hidden page's.
  if (ppPlaying && playerRemote) {
    const now = performance.now();
    if (now - ppLastSampleAt >= 150) {
      ppLastSampleAt = now;
      playerRemote.requestSample();
    }
    // Staleness safety net: if even pulled ticks stop arriving
    // (hub throttled to a standstill), the monitor cells go
    // dark after 1.5 s rather than claiming old notes are still
    // sounding. The spectrum decays on the same ppTickAt clock
    // in drawPpSpectrum.
    if (ppChanStates && Date.now() - ppTickAt > 1500) ppChanStates = null;
  }
  const sec = ppDisplaySec();
  if (ppSong) {
    const pos = $('ppPos');
    if (pos) pos.textContent = `${fmtSec(sec)} / ${fmtSec(ppTotalSec)}（tick ${ppTick.toLocaleString()} / ${ppSong.totalTicks.toLocaleString()}）`;
    const bt = $('ppBarTick');
    if (bt) bt.textContent = `BAR ${String(Math.floor(ppTick / 768) + 1).padStart(3, '0')} · TICK ${ppTick.toLocaleString()}`;
  }
  const ratio = ppTotalSec > 0 ? Math.min(1, sec / ppTotalSec) : 0;
  const fill = $('ppProgFill'), knob = $('ppSeekKnob');
  if (fill) fill.style.width = (ratio * 100) + '%';
  if (knob) knob.style.left = (ratio * 100) + '%';
  const lc = $('ppLoopCount');
  if (lc) lc.textContent = ppLoopCount > 0 ? `LOOP ×${ppLoopCount}` : '';
  if (ppCells.length && ppSong) {
    ppCells.forEach((cell, i) => {
      const t = ppSong.channels[i];
      const s = ppChanStates ? (ppChanStates[i] || 0) : 0;
      cell.className = 'chcell' + (t && t.pcm ? ' pcm' : '')
        + (s ? ' on' : '') + (s === 2 ? ' hot' : '');
    });
  }
  drawPpSpectrum();
}
async function ppCommand(cmd) {
  if (!playerRemote) {
    setPpStatus('⚠ このブラウザでは別窓リモコン（BroadcastChannel）が使えません');
    return;
  }
  setPpStatus(cmd === 'play' ? 'メイン画面で再生を実行中…' : 'メイン画面で停止を実行中…');
  const r = await playerRemote.sendCommand(cmd);
  if (r.timeout) {
    setPpStatus('⚠ メイン画面が開いていません（応答がありませんでした）');
    return;
  }
  if (cmd === 'play') {
    if (r.playing) {
      ppPlaying = true;
      renderPpButtons();
      setPpStateLabel(true);
      setPpStatus('▶ メイン画面で再生中です');
    } else if (r.audioState && r.audioState !== 'running') {
      setPpStatus('⚠ メイン画面の自動再生制限で音が出ていません（メイン画面を一度クリックしてから、もう一度再生してください）');
    } else {
      setPpStatus(`⚠ メイン画面で再生を開始できませんでした${r.error ? ': ' + r.error : ''}`);
    }
    return;
  }
  ppPlaying = false;
  renderPpButtons();
  setPpStateLabel(false);
  setPpStatus(r.ok ? '■ メイン画面で停止しました' : `⚠ 停止できませんでした: ${r.error || '不明なエラー'}`);
}
function ppInit() {
  renderPpSong();
  renderPpButtons();
  drawPpSpectrum();
  wire('ppPlay', 'click', () => ppCommand('play'));
  wire('ppStop', 'click', () => ppCommand('stop'));
  setPpStatus('メイン画面へ接続中…');
  if (playerRemote) {
    playerRemote.ping().then((alive) => {
      if (!alive && !ppSong)
        setPpStatus('⚠ メイン画面が開いていません（読み込み・再生にはメイン画面が必要です）');
    });
    playerRemote.requestState();
  }
  const loop = () => { ppRenderFrame(); requestAnimationFrame(loop); };
  requestAnimationFrame(loop);
}
try {
  if (typeof BroadcastChannel !== 'undefined' && !playerRemoteStale()) {
    const pbc = new BroadcastChannel(playerRemoteModule.playerRemoteChannelName(APP_VERSION));
    if (IS_PLAYER_POPUP) {
      playerRemote = playerRemoteModule.createPlayerRemote({
        channel: pbc,
        clientId: `player-pop:${Math.random().toString(36).slice(2)}`,
        onState: onPlayerRemoteState,
        // v29: master volume broadcasts from any window land here.
        onVolume: (v) => applyMasterVolume(v),
      });
      ppInit();
    } else if (!IS_POPUP) {
      playerRemote = playerRemoteModule.createPlayerRemote({
        channel: pbc,
        clientId: `player-main:${Math.random().toString(36).slice(2)}`,
        onCommand: executePlayerCommand,
        onHello: () => broadcastPlayerState(),
        // v25: the pop-out pulls fresh ticks (it is the visible
        // page when this one is hidden); answer promptly.
        onSample: () => maybeBroadcastPlayerTick(true),
        // v29: master volume sharing. A 'vol' broadcast from
        // another main window is applied silently; a 'volset'
        // request from a pop-out is applied AND rebroadcast as
        // 'vol' once, so every window converges on the value.
        // Applying never sends, so neither path can loop.
        onVolume: (v, isRequest) => {
          applyMasterVolume(v);
          if (isRequest && playerRemote) playerRemote.broadcastVolume(masterVolume());
        },
      });
    } else if (IS_POPUP && !followStale()) {
      // v27: the editor pop-out follows playback by listening to
      // the hub's player-protocol broadcasts (state + ticks). It
      // never sends on this channel beyond the protocol hello.
      // v28 fix: createPlayerRemote has NO onTick callback — the
      // protocol delivers BOTH message kinds to onState(state,
      // kind), with kind 'state' | 'tick'. v27 passed an onTick
      // property the remote silently ignored, so no tick ever
      // reached onPopupFollowTick and the pop-out never followed
      // at all (user report 2026-12-26); worse, every tick DID
      // reach onPopupFollowState and overwrote popupFollowState
      // with the tick payload (which has no song). Dispatch on
      // kind here, exactly like the player pop-out does.
      followRemote = playerRemoteModule.createPlayerRemote({
        channel: pbc,
        clientId: `editor-follow:${Math.random().toString(36).slice(2)}`,
        onState: (state, kind) => {
          if (kind === 'tick') onPopupFollowTick(state);
          else onPopupFollowState(state);
        },
        // v29: master volume broadcasts land here too (this
        // remote is also the pop-out's volume-request channel:
        // userSetMasterVolume sends 'volset' through it).
        onVolume: (v) => applyMasterVolume(v),
      });
      followRemote.requestState();
    }
  } else if (IS_PLAYER_POPUP) {
    setPpStatus(playerRemoteStale()
      ? `⚠ プレイヤー別窓モジュールが古い版です（このページは ${APP_VERSION}）。全ファイルをアップロードし直し、Ctrl+Shift+R で再読み込みしてください`
      : '⚠ このブラウザでは別窓リモコン（BroadcastChannel）が使えません');
    renderPpSong();
  }
} catch (e) {
  playerRemote = null;
  if (IS_PLAYER_POPUP) setPpStatus('⚠ 別窓リモコンを開始できませんでした: ' + e.message);
  log('⚠ プレイヤー別窓リモコンを開始できませんでした: ' + e.message);
}
// Generation report (v19 pattern): if the player-remote module
// that was actually loaded belongs to another edition, say so
// at startup instead of letting the pop-out fail silently.
if (playerRemoteStale()) {
  log(`⚠ プレイヤー別窓モジュールが古い版です（このページは ${APP_VERSION}、モジュールは ${playerRemoteModule.PLAYER_REMOTE_MODULE_VERSION || '不明'}）。全ファイルをアップロードし直し、Ctrl+Shift+R で再読み込みしてください`);
}
// Same generation report for the follow module (v27).
if (followStale()) {
  log(`⚠ 追っかけ再生モジュールが古い版です（このページは ${APP_VERSION}、モジュールは ${followModule.FOLLOW_MODULE_VERSION || '不明'}）。全ファイルをアップロードし直し、Ctrl+Shift+R で再読み込みしてください（追っかけ再生は無効）`);
}

// ---------- console track head / seek loop region / monitor (v21) --
let monitorTimeline = [];
let monitorCells = [];
function songLoopBudget(loops, fade) {
  if (!current || typeof wavExportModule.loopBudget !== 'function') return null;
  return wavExportModule.loopBudget(current.song, current.built, tickToSec, { loops, fade });
}
function updateTrackHead() {
  const fn = $('songFileName'), ti = $('songTitle'), me = $('songMeta'), ch = $('songChips');
  const loopEl = $('seekLoop'), markEl = $('seekMark');
  const mon = $('chanMonitor');
  if (!current) {
    if (fn) fn.textContent = 'NO SONG LOADED';
    if (ti) ti.textContent = 'WEB版MMLDRV';
    if (me) me.textContent = 'MMLを読み込むとここに曲情報が出ます';
    if (ch) ch.innerHTML = '';
    if (loopEl) loopEl.style.display = 'none';
    if (markEl) markEl.style.display = 'none';
    monitorTimeline = []; monitorCells = [];
    if (mon) mon.innerHTML = '<span class="note">曲を読み込むと発音モニターが出ます</span>';
    updateExportSpecs();
    return;
  }
  const { song, built } = current;
  if (fn) fn.textContent = current.name;
  if (ti) ti.textContent = song.title || current.name;
  const tempo = song.tempoMap && song.tempoMap.length ? song.tempoMap[0].tempo : null;
  if (me) me.textContent =
    `${built.channelOps.length}ch 使用（全${song.channels.length}ch）${tempo ? ` · テンポ ${tempo}` : ''} · ${built.totalTicks.toLocaleString()} tick`;
  const budget = songLoopBudget(1, false);
  if (ch) {
    let chips = built.modules.map(m => `<span class="tchip">M${m.module} <b>${m.chip}</b></span>`).join('');
    if (budget && budget.hasLoop)
      chips += `<span class="tchip">LOOP <b>${fmtSec(tickToSec(song, budget.loopStartTick))}</b></span>`;
    ch.innerHTML = chips;
  }
  if (loopEl && markEl) {
    if (budget && budget.hasLoop && built.totalTicks > 0) {
      const from = budget.loopStartTick / built.totalTicks * 100;
      loopEl.style.display = 'block';
      loopEl.style.left = from + '%';
      loopEl.style.width = (100 - from) + '%';
      markEl.style.display = 'block';
      markEl.style.left = from + '%';
    } else {
      loopEl.style.display = 'none';
      markEl.style.display = 'none';
    }
  }
  monitorTimeline = typeof videoExportModule.buildChannelTimeline === 'function'
    ? videoExportModule.buildChannelTimeline(song, built) : [];
  monitorCells = [];
  if (mon) {
    mon.innerHTML = '';
    if (!monitorTimeline.length) {
      mon.innerHTML = '<span class="note">発音モニター対象のチャンネルがありません</span>';
    } else {
      for (const t of monitorTimeline) {
        const d = document.createElement('div');
        d.className = 'chcell' + (t.pcm ? ' pcm' : '');
        d.title = `M${t.module} ch${t.ch}`;
        mon.appendChild(d);
        monitorCells.push(d);
      }
    }
  }
  updateExportSpecs();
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
    updateTrackHead();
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
  lastPosSec = 0;
  $('pos').textContent = `0:00.0 / ${fmtSec(tickToSec(song, built.totalTicks))}（tick 0 / ${built.totalTicks}）`;
  $('progFill').style.width = '0%';
  const knob = $('seekKnob');
  if (knob) knob.style.left = '0%';
  const bt = $('barTick');
  if (bt) bt.textContent = 'BAR 001 · TICK 0';
  renderModuleGains();
  updateTrackHead();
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
    followIndex = null;
    followTracker = null;
    renderFollowTargetOptions(null);
    followEditorText = null;
    setFollowRanges([], null);
    clearFollowScrollSuspension(); // v33
    renderInfo();
    $('diag').innerHTML = `<div class="err">⚠ コンパイルエラー${e.line ? `（${e.line}行目）` : ''}: ${e.message}</div>`;
    $('status').textContent = '読み込みに失敗しました';
    broadcastPlayerState(); // the pop-out console clears with the song
    log(`⚠ ${name}: コンパイルエラー${e.line ? `（${e.line}行目）` : ''}: ${e.message}`);
    if (e.line && source !== 'preset') markErrorLine(e.line);
    return { ok: false, error: e.message, errorLine: e.line || null };
  }
  restoreUserGains(text, compiled.song, name, compiled.built);
  moduleMute.clear(); // mute/solo are session state, reset per load
  moduleSolo.clear();
  // Loading a different song while one is playing stops the old
  // playback first (v30): the engine otherwise keeps sounding the
  // previous song under the new song's name, and the following
  // play press raced the stale engine state (user report,
  // 2026-12-26). Pressing play then runs the full
  // stop -> initialise -> load -> play sequence (startPlayback).
  if (node && vis.playing) stopPlayback();
  current = {
    name, source,
    song: compiled.song, built: compiled.built,
    sampleData: {}, missing: [], status: [],
  };
  loadedText = text;
  // v27 follow index: built from this compile, mapped onto the
  // editor's (LF-normalized) text. Preset loads never touch the
  // editor, so they get no index — follow stays off for them.
  followIndex = null;
  followTracker = null;
  followEditorText = null;
  setFollowRanges([], null);
  clearFollowScrollSuspension(); // v33: a new song starts un-suspended
  if (source !== 'preset' && !followStale()) {
    try {
      followIndex = followModule.buildFollowIndex(compiled.song, compiled.built, text, ta.value);
      if (followIndex) {
        followEditorText = ta.value;
        if (typeof followModule.createFollowTracker === 'function')
          followTracker = followModule.createFollowTracker(followIndex);
      }
    } catch { followIndex = null; followTracker = null; followEditorText = null; }
  }
  renderFollowTargetOptions(followIndex);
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
  broadcastPlayerState(); // the pop-out console shows the new song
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
  await ctx.audioWorklet.addModule('worklet.js?v=v37');
  node = new AudioWorkletNode(ctx, 'mmldrv-engine', { numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [2] });
  gainNode = ctx.createGain();
  gainNode.gain.value = $('vol').value / 100;
  node.connect(gainNode);
  // Analyser tap for the console spectrum / preview (v21): the
  // analyser is a pass-through, so the audible path is unchanged
  // (gain -> analyser -> destination).
  analyserNode = ctx.createAnalyser();
  analyserNode.fftSize = 2048;
  analyserNode.smoothingTimeConstant = 0.75;
  gainNode.connect(analyserNode);
  analyserNode.connect(ctx.destination);
  node.port.onmessage = (e) => {
    const d = e.data;
    if (d.type === 'ready') {
      if (current) current.totalSec = d.totalSec;
      if (readyWaiter) { const w = readyWaiter; readyWaiter = null; w(); }
    }
    if (d.type === 'progress' && current) {
      const total = current.totalSec || tickToSec(current.song, current.built.totalTicks);
      const tick = secToTick(current.song, Math.min(d.sec, total));
      lastPosSec = d.sec;
      $('status').textContent = '再生中…';
      $('pos').textContent = `${fmtSec(d.sec)} / ${fmtSec(total)}（tick ${tick} / ${current.built.totalTicks}）`;
      $('progFill').style.width = total > 0 ? Math.min(100, d.sec / total * 100) + '%' : '0%';
      const knob = $('seekKnob');
      if (knob) knob.style.left = (total > 0 ? Math.min(100, d.sec / total * 100) : 0) + '%';
      const bt = $('barTick');
      if (bt) bt.textContent = `BAR ${String(Math.floor(tick / 768) + 1).padStart(3, '0')} · TICK ${tick.toLocaleString()}`;
      vis.baseSec = d.sec;
      vis.baseAt = performance.now();
      // v25 driver 2: a tick rides out on worklet progress
      // messages too — they reach a hidden main page (iPad tab
      // model) where the rAF visual loop is suspended, which is
      // exactly when the pop-out used to starve. The ~10 Hz
      // throttle inside maybeBroadcastPlayerTick still applies.
      maybeBroadcastPlayerTick();
    }
    if (d.type === 'ended') {
      $('status').textContent = '終了';
      stopVisuals('STOPPED');
      if (editorRemote) editorRemote.broadcastPlayState({ playing: false, ended: true });
      broadcastPlayerState({ ended: true });
    }
    if (d.type === 'looped') {
      log('↩ ループしました');
      loopCounter++;
      const lc = $('loopCount');
      if (lc) lc.textContent = `LOOP ×${loopCounter}`;
      broadcastPlayerState();
    }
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
// Resolved by the worklet's 'ready' message (see the onmessage
// handler in ensureNode). startPlayback waits for it so 'play' is
// only ever posted to a fully-initialised engine (v30).
let readyWaiter = null;
async function startPlayback() {
  if (!current) return { ok: false, error: '曲が読み込まれていません' };
  // User prescription (2026-12-26): pressing play ALWAYS runs
  // stop -> initialise -> load -> play, in that order. The old
  // flow posted 'init' and 'play' back-to-back; when a new MML
  // was dropped in during playback, the 'play' could land on the
  // previous song's still-ready engine (or an init still in
  // flight), and the new song never sounded. Stopping first and
  // waiting for the engine's 'ready' before posting 'play'
  // removes the whole class.
  stopPlayback();
  if (!ctx) ctx = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: 44100 });
  await ctx.resume();
  await ensureNode();
  if (!ensureNode.wasmBinary) {
    try { ensureNode.wasmBinary = await (await fetch('ymfm.wasm?v=v37')).arrayBuffer(); }
    catch { ensureNode.wasmBinary = null; }
  }
  if (!ensureNode.fmgenWasmBinary) {
    try { ensureNode.fmgenWasmBinary = await (await fetch('fmgen.wasm?v=v37')).arrayBuffer(); }
    catch { ensureNode.fmgenWasmBinary = null; }
  }
  const readyP = new Promise(res => { readyWaiter = res; });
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
    moduleBalances: balancesForInit(),
  });
  // Wait until the engine reports 'ready' for THIS init (with a
  // generous timeout so a dead engine degrades to the old
  // pendingPlay behaviour instead of hanging the button forever).
  await Promise.race([readyP, new Promise(res => setTimeout(res, 15000))]);
  readyWaiter = null;
  node.port.postMessage({ type: 'play' });
  $('status').textContent = '再生中…';
  startVisuals();
  const audioState = ctx.state;
  if (audioState !== 'running') setPlayState('PAUSED');
  if (audioState !== 'running')
    log('⚠ ブラウザの自動再生制限で音が出ていません（この画面を一度クリックすると再生されます）');
  if (editorRemote)
    editorRemote.broadcastPlayState({ playing: audioState === 'running', audioState });
  broadcastPlayerState();
  return { ok: true, playing: audioState === 'running', audioState };
}
function stopPlayback() {
  if (node) node.port.postMessage({ type: 'stop' });
  $('status').textContent = '停止';
  stopVisuals('STOPPED');
  if (editorRemote) editorRemote.broadcastPlayState({ playing: false });
  broadcastPlayerState();
}
wire('play', 'click', () => { startPlayback(); });
wire('stop', 'click', () => { stopPlayback(); });

// ---------- master volume, shared across windows (v29) ----------
// User report on v28: 「メイン画面のマスターボリュームとエディ
// タのマスターボリュームが同期されてない」. Inventory of the
// shipped package: there is exactly ONE master volume control,
// #vol in the transport section — but every page instance (main
// window, editor pop-out, player pop-out) runs its own copy of
// this page with its own #vol state, and nothing propagated a
// change between instances. Each window therefore held its own
// value (a fresh window always started at 100%), the audible
// gain followed only the main window's own slider, and the
// pop-outs had no visible volume control at all. Fix: the value
// is shared over the player protocol (src/player-remote.js):
//   - a genuine user edit in ANY window travels: the hub
//     broadcasts 'vol'; a pop-out sends 'volset' and the hub
//     applies it and rebroadcasts 'vol' once;
//   - applyMasterVolume (below) only writes — it never sends —
//     so a received value can never echo back (no loop);
//   - the full player state carries masterVol, so a window
//     opened later starts from the hub's current value;
//   - both pop-outs gain a visible master volume control of
//     their own (#popupVol in the editor pop-out's remote bar,
//     #ppVol in the player pop-out), all fed by the same apply.
function masterVolume() {
  const el = $('vol');
  const n = el ? parseInt(el.value, 10) : NaN;
  // Default master volume is 50% (v30, user request 2026-12-26);
  // the sliders themselves also start at value="50" in index.html.
  return Number.isFinite(n) ? Math.min(100, Math.max(0, n)) : 50;
}
function applyMasterVolume(v) {
  const n = playerRemoteModule && typeof playerRemoteModule.clampMasterVolume === 'function'
    ? playerRemoteModule.clampMasterVolume(v) : Math.min(100, Math.max(0, Math.round(Number(v) || 0)));
  // Every volume widget in this document converges on the value
  // (the ones belonging to other modes are hidden here, but
  // their state is this instance's state — keep it truthful).
  for (const id of ['vol', 'popupVol', 'ppVol']) {
    const el = $(id);
    if (el && el.value !== String(n)) el.value = n;
  }
  for (const id of ['volVal', 'popupVolVal', 'ppVolVal']) {
    const el = $(id);
    if (el) el.textContent = n + '%';
  }
  if (gainNode) gainNode.gain.value = n / 100;
  const mm = $('masterMeter');
  if (mm && !vis.playing) mm.style.width = n + '%';
}
function userSetMasterVolume(v) {
  applyMasterVolume(v);
  const n = masterVolume();
  if (IS_PLAYER_POPUP) { if (playerRemote) playerRemote.sendVolume(n); }
  else if (IS_POPUP) { if (followRemote) followRemote.sendVolume(n); }
  else if (playerRemote) playerRemote.broadcastVolume(n);
}
wire('vol', 'input', () => userSetMasterVolume($('vol').value));
wire('popupVol', 'input', () => userSetMasterVolume($('popupVol').value));
wire('ppVol', 'input', () => userSetMasterVolume($('ppVol').value));

// ---------- console visuals (v21) ----------
// Live spectrum (AnalyserNode tapped off the master gain — see
// ensureNode), the channel monitor (compiled note timeline vs
// the progress clock) and the export-panel preview canvas, all
// driven by one rAF loop while playing. The progress messages
// re-base the clock (vis.baseSec/baseAt); between them the loop
// interpolates, so the monitor moves smoothly even though the
// worklet reports position only a few times a second. Nothing
// here touches the audio path.
let analyserNode = null;
const vis = { playing: false, raf: 0, baseSec: 0, baseAt: 0, lastPreview: 0 };
let loopCounter = 0;
function visSec() {
  return vis.baseSec + (vis.playing ? (performance.now() - vis.baseAt) / 1000 : 0);
}
function setPlayState(s) {
  const el = $('playState');
  if (el) el.textContent = s;
  const w = $('playStateWrap');
  if (w) w.classList.toggle('playing', s === 'PLAYING');
}
function canvasCtx(id) {
  const el = $(id);
  if (!el || typeof el.getContext !== 'function') return null;
  try { return el.getContext('2d'); } catch { return null; }
}
function analyserBands() {
  const out = new Float32Array(64);
  if (!analyserNode || !ctx) return out;
  const data = new Uint8Array(analyserNode.frequencyBinCount);
  analyserNode.getByteFrequencyData(data);
  const sr = ctx.sampleRate;
  for (let b = 0; b < 64; b++) {
    const f0 = 30 * Math.pow(16000 / 30, b / 64);
    const f1 = 30 * Math.pow(16000 / 30, (b + 1) / 64);
    const k0 = Math.max(1, Math.floor(f0 * analyserNode.fftSize / sr));
    const k1 = Math.min(data.length - 1, Math.max(k0, Math.floor(f1 * analyserNode.fftSize / sr)));
    let peak = 0;
    for (let k = k0; k <= k1; k++) if (data[k] > peak) peak = data[k];
    out[b] = peak / 255;
  }
  return out;
}
function analyserWave() {
  const cols = 256;
  const min = new Float32Array(cols), max = new Float32Array(cols);
  if (!analyserNode) return { min, max };
  const data = new Uint8Array(analyserNode.fftSize);
  analyserNode.getByteTimeDomainData(data);
  for (let c = 0; c < cols; c++) {
    const a = Math.floor(data.length * c / cols);
    const b = Math.max(a + 1, Math.floor(data.length * (c + 1) / cols));
    let lo = 0, hi = 0;
    for (let i = a; i < b; i++) {
      const s = (data[i] - 128) / 128;
      if (s < lo) lo = s;
      if (s > hi) hi = s;
    }
    min[c] = lo; max[c] = hi;
  }
  return { min, max };
}
function drawSpectrumCanvas(bands) {
  const g = canvasCtx('spectrumCanvas');
  if (!g) return;
  const W = 880, H = 296;
  g.fillStyle = '#070a0f';
  g.fillRect(0, 0, W, H);
  g.strokeStyle = 'rgba(255,255,255,0.05)';
  for (let q = 1; q < 4; q++) {
    const y = H * q / 4;
    g.beginPath(); g.moveTo(0, y); g.lineTo(W, y); g.stroke();
  }
  const grad = g.createLinearGradient(0, H, 0, 0);
  grad.addColorStop(0, '#0e7d72');
  grad.addColorStop(0.65, '#2fe6cf');
  grad.addColorStop(1, '#ffb454');
  g.fillStyle = grad;
  const n = 64, bw = W / n;
  for (let b = 0; b < n; b++) {
    const v = bands ? bands[b] : 0;
    const h = Math.max(3, v * H * 0.96);
    g.fillRect(b * bw + bw * 0.18, H - h, bw * 0.64, h);
  }
}
function updateMonitor(tick) {
  if (!monitorCells.length || typeof videoExportModule.channelStatesAt !== 'function') return;
  const states = tick >= 0 && current
    ? videoExportModule.channelStatesAt(monitorTimeline, tick) : null;
  monitorCells.forEach((cell, i) => {
    const t = monitorTimeline[i];
    const s = states ? states[i] : null;
    cell.className = 'chcell' + (t && t.pcm ? ' pcm' : '')
      + (s && s.on ? ' on' : '') + (s && s.on && s.hot ? ' hot' : '');
  });
}
function drawPreviewFrame() {
  const g = canvasCtx('videoPreview');
  if (!g || typeof videoExportModule.drawVideoFrame !== 'function') return;
  const W = 640, H = 360;
  const sec = current ? visSec() : 0;
  const total = current ? (current.totalSec || tickToSec(current.song, current.built.totalTicks)) : 0;
  const view = {
    style: expState.style,
    title: current ? (current.song.title || current.name) : 'WEB版MMLDRV',
    fileName: current ? current.name : '',
    timeText: `${fmtSec(sec)} / ${fmtSec(total)}`,
    loopText: '',
    progress: total > 0 ? Math.min(1, sec / total) : 0,
    loopFrom: null,
  };
  if (current) {
    const b = songLoopBudget(1, false);
    if (b && b.hasLoop) {
      view.loopFrom = total > 0 ? tickToSec(current.song, b.loopStartTick) / total : null;
      view.loopText = `LOOP x${expState.loops}`;
    }
  }
  if (expState.style === 'unified') {
    const pu = current ? buildPreviewUnified(sec) : null;
    if (pu) {
      view.unified = pu.unified;
      view.progress = pu.progress;
      view.loopFrom = pu.loopFrom;
    } else view.bands = analyserBands();
  }
  else if (expState.style === 'wave') view.wave = analyserWave();
  else if (expState.style === 'grid') {
    view.channels = current && typeof videoExportModule.channelStatesAt === 'function'
      ? videoExportModule.channelStatesAt(monitorTimeline, secToTick(current.song, Math.min(sec, total)))
      : [];
  } else view.bands = analyserBands();
  videoExportModule.drawVideoFrame(g, W, H, view);
}
// Live preview data for the unified style (v24): the same roll
// expansion the export performs, built from the panel's loop
// settings, with the playhead mapped onto the export timeline
// (past the export length it keeps cycling the loop body, like
// playback itself). Bands/scope come from the live analyser;
// the note/keyboard/monitor layers follow the compiled song.
function buildPreviewUnified(sec) {
  if (!current || typeof videoExportModule.buildRollNotes !== 'function') return null;
  const b = songLoopBudget(expState.loops, expState.fade);
  if (!b) return null;
  const roll = videoExportModule.buildRollNotes(monitorTimeline, current.song, b);
  const totalU = roll.totalSec > 0 ? roll.totalSec
    : tickToSec(current.song, current.built.totalTicks);
  let tSec = Math.min(Math.max(0, sec), totalU);
  if (b.hasLoop && sec > totalU) {
    const ls = tickToSec(current.song, b.loopStartTick);
    tSec = ls + ((sec - ls) % b.spanSec);
  }
  const tick = typeof videoExportModule.displayTickAt === 'function'
    ? videoExportModule.displayTickAt(current.song, b, tSec) : 0;
  const [w] = EXP_RES[expState.res] || EXP_RES.fhd;
  return {
    unified: {
      roll, tSec,
      states: videoExportModule.channelStatesAt(monitorTimeline, tick),
      moduleMuted: Object.fromEntries(
        current.built.modules.map(m => [m.module, effectiveGainLin(m.module) === 0])),
      bands: analyserBands(),
      scope: analyserWave(),
      bpm: typeof videoExportModule.tempoAtTick === 'function'
        ? videoExportModule.tempoAtTick(current.song, tick) : null,
      moduleText: typeof videoExportModule.videoModuleText === 'function'
        ? videoExportModule.videoModuleText(current.built) : '',
      metaText: typeof videoExportModule.videoMetaText === 'function'
        ? videoExportModule.videoMetaText(w, expState.fps) : '',
    },
    progress: totalU > 0 ? tSec / totalU : 0,
    loopFrom: b.hasLoop && totalU > 0
      ? tickToSec(current.song, b.loopStartTick) / totalU : null,
  };
}
function drawIdleVisuals() {
  drawSpectrumCanvas(null);
  drawPreviewFrame();
}
function visLoop() {
  if (!vis.playing) return;
  const bands = analyserBands();
  drawSpectrumCanvas(bands);
  let level = 0;
  for (let b = 0; b < 64; b++) if (bands[b] > level) level = bands[b];
  if (current) {
    const total = current.totalSec || tickToSec(current.song, current.built.totalTicks);
    const tickNow = secToTick(current.song, Math.min(visSec(), total));
    updateMonitor(tickNow);
    updateFollow(tickNow, loopCounter);
  }
  maybeBroadcastPlayerTick();
  for (const [mod, r] of moduleRows)
    r.meterFill.style.width = (meterBase(mod) * (0.25 + 0.75 * level) * 100).toFixed(1) + '%';
  const mm = $('masterMeter');
  if (mm) mm.style.width = (($('vol').value) * (0.2 + 0.8 * level)).toFixed(1) + '%';
  const now = performance.now();
  if (now - vis.lastPreview > 66) { // preview at ~15 fps is enough
    vis.lastPreview = now;
    drawPreviewFrame();
  }
  vis.raf = requestAnimationFrame(visLoop);
}
function startVisuals() {
  vis.playing = true;
  vis.baseSec = 0;
  lastPosSec = 0;
  vis.baseAt = performance.now();
  startPlayerTickTimer(); // v25 driver 3 (interval safety net)
  loopCounter = 0;
  const lc = $('loopCount');
  if (lc) lc.textContent = '';
  setPlayState('PLAYING');
  cancelAnimationFrame(vis.raf);
  vis.raf = requestAnimationFrame(visLoop);
}
function stopVisuals(state) {
  vis.playing = false;
  stopPlayerTickTimer();
  cancelAnimationFrame(vis.raf);
  setPlayState(state || 'STOPPED');
  updateMonitor(-1);
  setFollowRanges([], null);
  clearFollowScrollSuspension(); // v33: a fresh play follows again
  if (followTracker) followTracker.reset(); // v29: next play re-picks the anchor primary
  refreshMixerStates();
  const mm = $('masterMeter');
  if (mm) mm.style.width = $('vol').value + '%';
  drawIdleVisuals();
}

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
// WASM byte fetch shared by both exports (cached on ensureNode,
// exactly like startPlayback): the engine cannot fetch inside
// the worklet scope, and the offline renderers need the bytes in
// the init message just the same.
async function fetchWasmBytes() {
  if (!ensureNode.wasmBinary) {
    try { ensureNode.wasmBinary = await (await fetch('ymfm.wasm?v=v37')).arrayBuffer(); }
    catch { ensureNode.wasmBinary = null; }
  }
  if (!ensureNode.fmgenWasmBinary) {
    try { ensureNode.fmgenWasmBinary = await (await fetch('fmgen.wasm?v=v37')).arrayBuffer(); }
    catch { ensureNode.fmgenWasmBinary = null; }
  }
}
// The init message both exports send — the SAME one startPlayback
// sends, current module gains (mute/solo included) and all.
function buildExportInit(loopsBool) {
  return {
    type: 'init',
    modules: current.built.modules,
    channels: workletChannels(current.song, current.built, { loops: loopsBool }),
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
    moduleBalances: balancesForInit(),
  };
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
    await fetchWasmBytes();
    // Loop budget (v21): the export panel's loop count / fade
    // settings, computed by wav-export.js loopBudget — the same
    // helper the video export uses, so both agree on length.
    // The defaults (2 loops, fade on) reproduce the v18 form
    // exactly: first pass + one loop body, fade over the last
    // fadeSecondsFor(total) seconds.
    const budget = wavExportModule.loopBudget(
      current.song, current.built, tickToSec,
      { loops: expState.loops, fade: expState.fade });
    const hasLoop = budget.hasLoop;
    let loopOpt = {};
    if (hasLoop) {
      loopOpt = { loops: true, maxSeconds: budget.maxSeconds, fadeSeconds: budget.fadeSeconds, expectedSec: budget.totalSec };
      log(`💾 WAV書き出しを開始: ${current.name}（${expState.loops}ループ分${budget.fadeSeconds > 0 ? `＋末尾フェードアウト ${budget.fadeSeconds.toFixed(1)} 秒` : '・フェードアウトなし'}、モジュール別ボリュームを反映／音量スライダーは含みません）`);
    } else {
      log(`💾 WAV書き出しを開始: ${current.name}（1パス分＋余韻、モジュール別ボリュームを反映／音量スライダーは含みません）`);
    }
    $('status').textContent = 'WAV書き出し中…';
    const result = await wavExportModule.renderSongToWav({
      init: buildExportInit(loopOpt.loops === true),
      maxSeconds: loopOpt.maxSeconds,
      fadeSeconds: loopOpt.fadeSeconds,
      onProgress: (r) => {
        setExportProgress(r, `WAV書き出し中… ${Math.floor(r * 100)}%`);
        $('status').textContent = `WAV書き出し中… ${Math.floor(r * 100)}%`;
      },
    });
    const name = exportFileBase() + '.wav';
    downloadBlob(new Blob([result.bytes], { type: 'audio/wav' }), name);
    // Result sanity (v19): a loop export must actually BE the
    // budgeted length. If the numbers disagree, say so loudly
    // instead of printing a success line over a short file —
    // that mismatch is how a stale module would show up.
    if (hasLoop && (result.twoLoops !== true || Math.abs(result.seconds - loopOpt.expectedSec) > 0.25)) {
      log(`⚠ WAVを書き出しましたが、長さが${expState.loops}ループ分の想定（${loopOpt.expectedSec.toFixed(1)} 秒）と違う ${result.seconds.toFixed(1)} 秒でした: ${name} — 古いモジュールが混ざっている可能性があります。全ファイルをアップロードし直し、Ctrl+Shift+R で再読み込みしてから書き出し直してください`);
      $('status').textContent = 'WAV書き出し完了（長さに警告あり）';
    } else {
      log(hasLoop
        ? `⬇ WAVを書き出しました: ${name}（${result.seconds.toFixed(1)} 秒＝${expState.loops}ループ分（1パス ${result.songSeconds.toFixed(1)} 秒）${result.fadeSeconds > 0 ? `・末尾 ${result.fadeSeconds.toFixed(1)} 秒フェードアウト` : '・フェードアウトなし'} / 44.1kHz ステレオ 16bit / ${(result.bytes.length / 1024).toFixed(0)} KB / ピーク ${result.peak.toFixed(3)}）`
        : `⬇ WAVを書き出しました: ${name}（${result.seconds.toFixed(1)} 秒＝曲 ${result.songSeconds.toFixed(1)} 秒＋余韻 / 44.1kHz ステレオ 16bit / ${(result.bytes.length / 1024).toFixed(0)} KB / ピーク ${result.peak.toFixed(3)}）`);
      $('status').textContent = 'WAV書き出し完了';
    }
    setExportProgress(1, `完了: ${name}`);
  } catch (e) {
    log('⚠ WAV書き出し失敗: ' + (e && e.message || e));
    $('status').textContent = 'WAV書き出しに失敗しました';
    setExportProgress(0, 'WAV書き出しに失敗しました');
  } finally {
    exportingWav = false;
    if (btn) btn.disabled = false;
  }
}
wire('exportWav', 'click', () => { exportWavFile(); });

// ---------- export panel (v21, from the approved UI proposal) --
// One shared state for the panel's LOOP / FADE controls: the
// video (MP4) and audio (WAV) tabs drive the same values, and
// both exports read them, so the two files always agree on
// length. Defaults (2 loops, fade on) are exactly the v18 WAV
// form the user confirmed.
const expState = { tab: 'video', res: 'fhd', style: 'unified', fps: 60, loops: 2, fade: true };
const EXP_RES = { fhd: [1920, 1080, 'FullHD'], hd: [1280, 720, 'HD'] };
function fmtMB(bytes) { return '約 ' + Math.max(1, Math.round(bytes / 1e6)) + ' MB'; }
function updateExportSpecs() {
  const [w, h, resLabel] = EXP_RES[expState.res] || EXP_RES.fhd;
  const pvR = $('pvResBadge');
  if (pvR) pvR.textContent = `${w} × ${h}`;
  const pvS = $('pvStyleBadge');
  if (pvS && videoExportModule.VIDEO_STYLE_LABELS)
    pvS.textContent = videoExportModule.VIDEO_STYLE_LABELS[expState.style] || '';
  const vSpec = $('videoSpec'), aSpec = $('audioSpec');
  let lenText = '—', vLenText = '—', vSize = '—', aSize = '—';
  if (current) {
    const b = songLoopBudget(expState.loops, expState.fade);
    if (b) {
      const seconds = b.hasLoop ? b.totalSec : b.songSec;
      lenText = b.hasLoop
        ? `${fmtSec(b.totalSec)}（${expState.loops}ループ${b.fadeSeconds > 0 ? `＋フェード ${b.fadeSeconds.toFixed(1)}秒` : ''}）`
        : `約 ${fmtSec(b.songSec)}（1パス＋余韻）`;
      const vbps = typeof videoExportModule.videoBitrateFor === 'function'
        ? videoExportModule.videoBitrateFor(w, h, expState.fps) : 8000000;
      // v37: the MP4 opens with the eyecatch (title card), so
      // the video's length / size estimates include it. The WAV
      // figures stay on the song alone.
      const eyeSec = typeof videoExportModule.EYECATCH_SECONDS === 'number'
        ? videoExportModule.EYECATCH_SECONDS : 0;
      vLenText = `約 ${fmtSec(seconds + eyeSec)}（冒頭アイキャッチ ${eyeSec} 秒を含む）`;
      vSize = fmtMB((vbps + 192000) * (seconds + eyeSec) / 8);
      aSize = fmtMB(seconds * 44100 * 4 + 44);
    }
  }
  if (vSpec) vSpec.innerHTML =
    `<div><span>解像度</span><b>${w} × ${h} (${resLabel})</b></div>` +
    `<div><span>長さ</span><b>${vLenText}</b></div>` +
    `<div><span>音声</span><b>AAC 192kbps / 44.1kHz</b></div>` +
    `<div><span>想定サイズ</span><b>${vSize}</b></div>`;
  if (aSpec) aSpec.innerHTML =
    `<div><span>長さ</span><b>${lenText}</b></div>` +
    `<div><span>想定サイズ</span><b>${aSize}</b></div>`;
}
function setExportProgress(ratio, text) {
  const wrap = $('expProgWrap');
  if (wrap) wrap.style.display = '';
  const fill = $('expProgFill');
  if (fill) fill.style.width = Math.floor(Math.max(0, Math.min(1, ratio)) * 100) + '%';
  const st = $('expStatus');
  if (st && text) st.textContent = text;
}
function setExpTab(tab) {
  expState.tab = tab;
  const v = $('videoPane'), a = $('audioPane');
  if (v) v.style.display = tab === 'video' ? '' : 'none';
  if (a) a.style.display = tab === 'audio' ? '' : 'none';
  const tv = $('expTabVideo'), tb = $('expTabAudio');
  if (tv) tv.classList.toggle('on', tab === 'video');
  if (tb) tb.classList.toggle('on', tab === 'audio');
}
wire('expTabVideo', 'click', () => setExpTab('video'));
wire('expTabAudio', 'click', () => setExpTab('audio'));
// Export panel folding (v23): the panel starts collapsed so
// the main page stays compact; the toggle opens it in place.
wire('exportToggle', 'click', () => {
  const panel = $('exportPanel');
  if (!panel) return;
  const collapsed = panel.classList.toggle('collapsed');
  const btn = $('exportToggle');
  if (btn) btn.textContent = collapsed ? '開く' : '閉じる';
});
function segWire(selector, fn) {
  document.querySelectorAll(selector).forEach(btn =>
    btn.addEventListener('click', () => fn(btn)));
}
function segSelect(selector, pred) {
  document.querySelectorAll(selector).forEach(btn =>
    btn.classList.toggle('on', !!pred(btn)));
}
segWire('#resSeg button', (btn) => {
  expState.res = btn.dataset.res || 'fhd';
  segSelect('#resSeg button', b => b === btn);
  updateExportSpecs();
});
segWire('#styleSeg button', (btn) => {
  expState.style = btn.dataset.style || 'spectrum';
  segSelect('#styleSeg button', b => b === btn);
  updateExportSpecs();
  drawPreviewFrame();
});
segWire('#fpsSeg button', (btn) => {
  expState.fps = parseInt(btn.dataset.fps, 10) || 60;
  segSelect('#fpsSeg button', b => b === btn);
  updateExportSpecs();
});
segWire('.loopSeg button', (btn) => {
  expState.loops = parseInt(btn.dataset.loops, 10) || 2;
  segSelect('.loopSeg button', b => b.dataset.loops === btn.dataset.loops);
  updateExportSpecs();
});
document.querySelectorAll('.fadeToggle').forEach(t =>
  t.addEventListener('change', () => {
    expState.fade = !!t.checked;
    document.querySelectorAll('.fadeToggle').forEach(x => { x.checked = expState.fade; });
    updateExportSpecs();
  }));
// WebCodecs gate (v21): without VideoEncoder/AudioEncoder the
// video export cannot run. Say so in the panel and disable the
// button — the player itself is unaffected.
if (typeof videoExportModule.webCodecsAvailable !== 'function'
  || !videoExportModule.webCodecsAvailable()) {
  const un = $('videoUnavailable');
  if (un) un.style.display = '';
  const bv = $('exportVideo');
  if (bv) bv.disabled = true;
}

// ---------- video (MP4) export (v21) ----------
let exportingVideo = false;
let exportCancelFlag = false;
// Generation guard, same pattern as the WAV one (v19): a stale
// video-export module must abort loudly, never produce a
// plausible-looking wrong file.
function videoExportStale() {
  return videoExportModule.VIDEO_EXPORT_MODULE_VERSION !== APP_VERSION
    || typeof videoExportModule.exportSongToMp4 !== 'function';
}
async function exportVideoFile() {
  if (exportingVideo) return;
  if (!current) { log('⚠ 書き出す曲が読み込まれていません'); return; }
  if (videoExportStale()) {
    log(`⚠ 動画書き出しを中止しました: 書き出しモジュールが古い版です（このページは ${APP_VERSION}、モジュールは ${videoExportModule.VIDEO_EXPORT_MODULE_VERSION || '不明'}）。全ファイルをアップロードし直し、Ctrl+Shift+R で再読み込みしてください`);
    $('status').textContent = '動画書き出しを中止しました（モジュールの版が混ざっています）';
    return;
  }
  if (!videoExportModule.webCodecsAvailable()) {
    log('⚠ このブラウザでは WebCodecs が使えないため、動画書き出しはできません');
    $('status').textContent = '動画書き出しはこのブラウザでは使えません';
    return;
  }
  exportingVideo = true;
  exportCancelFlag = false;
  const btn = $('exportVideo');
  if (btn) btn.disabled = true;
  try {
    await fetchWasmBytes();
    const [w, h] = EXP_RES[expState.res] || EXP_RES.fhd;
    setExportProgress(0, 'レンダリング準備中…');
    $('status').textContent = '動画書き出し中…';
    log(`🎬 動画書き出しを開始: ${current.name}（${w}×${h} / ${expState.fps}fps / スタイル ${expState.style} / ${expState.loops}ループ${expState.fade ? '＋フェードアウト' : ''}、モジュール別ボリュームを反映／音量スライダーは含みません）`);
    const result = await videoExportModule.exportSongToMp4({
      init: buildExportInit(true),
      song: current.song, built: current.built,
      options: {
        width: w, height: h, fps: expState.fps, style: expState.style,
        loopCount: expState.loops, fadeOn: expState.fade,
        moduleMuted: Object.fromEntries(current.built.modules.map(m => [m.module, effectiveGainLin(m.module) === 0])),
        title: current.song.title || current.name, fileName: current.name,
      },
      onProgress: (r) => {
        setExportProgress(r, `レンダリング中… ${Math.floor(r * 100)}%`);
        $('status').textContent = `動画書き出し中… ${Math.floor(r * 100)}%`;
      },
      shouldCancel: () => exportCancelFlag,
    });
    if (result.cancelled) {
      log('ℹ 動画書き出しをキャンセルしました');
      setExportProgress(0, 'キャンセルしました');
      $('status').textContent = '動画書き出しをキャンセルしました';
      return;
    }
    const name = exportFileBase()
      + `_${expState.res === 'fhd' ? 'FullHD' : 'HD'}_${expState.fps}fps.mp4`;
    downloadBlob(new Blob([result.data], { type: 'video/mp4' }), name);
    log(`⬇ MP4を書き出しました: ${name}（${result.seconds.toFixed(1)} 秒 / ${w}×${h} ${expState.fps}fps / ${(result.data.length / 1e6).toFixed(1)} MB / 映像 ${result.videoSamples} サンプル・音声 ${result.audioSamples} サンプル）`);
    setExportProgress(1, `完了: ${name}`);
    $('status').textContent = '動画書き出し完了';
  } catch (e) {
    log('⚠ 動画書き出し失敗: ' + (e && e.message || e));
    setExportProgress(0, '動画書き出しに失敗しました');
    $('status').textContent = '動画書き出しに失敗しました';
  } finally {
    exportingVideo = false;
    if (btn) btn.disabled = false;
  }
}
wire('exportVideo', 'click', () => { exportVideoFile(); });
wire('cancelExport', 'click', () => { exportCancelFlag = true; });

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
// Same report for the video-export module (v21).
if (videoExportStale()) {
  log(`⚠ 動画書き出しモジュールが古い版です（このページは ${APP_VERSION}、モジュールは ${videoExportModule.VIDEO_EXPORT_MODULE_VERSION || '不明'}）。全ファイルをアップロードし直し、Ctrl+Shift+R で再読み込みしてください`);
}

updateExportSpecs();
{
  const mm = $('masterMeter');
  if (mm) mm.style.width = '100%';
}
drawIdleVisuals();
renderEditor();
if (!IS_POPUP && !IS_PLAYER_POPUP) loadPresets(); // pop-outs are single-purpose: no presets/playback of their own
