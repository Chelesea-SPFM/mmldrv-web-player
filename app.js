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

import { tickToSec } from './compiler.js?v=v11';
import { compileSong, resolveSamples, workletChannels, workletSamples, classifyInputFile, usedSampleEntries } from './prepare.js?v=v11';
import { highlightText } from './editor-highlight.js?v=v11';
import { mixGainsFor } from './mix-gains.js?v=v11';
import { extractZipEntries, inflateRawViaDecompressionStream } from './zip-extract.js?v=v11';
import { encodeSjis } from './sjis-encode.js?v=v11';
import { createStoreZip } from './zip-store.js?v=v11';

const $ = (id) => document.getElementById(id);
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
// browser (localStorage, keyed by a hash of the MML text), so a
// balance tuned by ear comes back the next time the same song is
// loaded, and one song's tuning never leaks into another.
const userGainDb = {};
let gainStoreKey = null;
function songGainKey(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return 'mmldrv-gains:' + (h >>> 0).toString(16) + ':' + text.length;
}
function saveUserGains() {
  if (!gainStoreKey) return;
  try {
    if (Object.keys(userGainDb).length) localStorage.setItem(gainStoreKey, JSON.stringify(userGainDb));
    else localStorage.removeItem(gainStoreKey);
  } catch { /* storage unavailable (private mode etc.): session-only */ }
}
function restoreUserGains(text) {
  gainStoreKey = songGainKey(text);
  for (const k of Object.keys(userGainDb)) delete userGainDb[k];
  try {
    const saved = JSON.parse(localStorage.getItem(gainStoreKey) || '{}');
    for (const [k, v] of Object.entries(saved))
      if (Number.isFinite(v)) userGainDb[k] = Math.max(-24, Math.min(24, v));
  } catch { /* corrupted/unavailable: start flat */ }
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
$('resetGains').addEventListener('click', () => {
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
let edFontPx = 14; // matches --edfs default in index.html
let edLines = [], edNums = [];
let edCaretLine = 1;
let edErrorLine = null;       // 1-based line of a thrown compile error
let edIssueLines = new Set(); // 1-based lines from diagnostics.lineIssues
let edRenderQueued = false;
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
  $('backdropCode').style.transform = `translate(${-ta.scrollLeft}px, ${-ta.scrollTop}px)`;
  $('gutterInner').style.transform = `translateY(${-ta.scrollTop}px)`;
}
function renderEditor() {
  const lines = ta.value.split('\n');
  const hl = highlightText(ta.value);
  $('gutterInner').innerHTML = lines.map((_, i) => `<div class="gnum">${i + 1}</div>`).join('');
  $('backdropCode').innerHTML = hl.map(segs =>
    '<div class="bl">' + segs.map(s => s.cls ? `<span class="tk-${s.cls}">${escHtml(s.text)}</span>` : escHtml(s.text)).join('') + '</div>'
  ).join('');
  edLines = [...$('backdropCode').children];
  edNums = [...$('gutterInner').children];
  $('gutter').style.width = `calc(${String(lines.length).length}ch + 26px)`;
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
  queueRenderEditor();
});
for (const ev of ['keyup', 'click', 'select']) ta.addEventListener(ev, () => {
  const ln = ta.value.slice(0, ta.selectionStart).split('\n').length;
  if (ln !== edCaretLine) { edCaretLine = ln; applyEditorMarks(); }
});
ta.addEventListener('keydown', (e) => {
  if (e.key === 'Tab') {
    // Genuine editor: Tab inserts a literal tab (tab width 4).
    e.preventDefault();
    ta.setRangeText('\t', ta.selectionStart, ta.selectionEnd, 'end');
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
    e.preventDefault();
    loadAndPlay();
  }
});
document.querySelectorAll('.fsBtn').forEach(b => b.addEventListener('click', () => {
  edFontPx = +b.dataset.fs;
  $('editor').style.setProperty('--edfs', edFontPx + 'px');
  document.querySelectorAll('.fsBtn').forEach(x => x.classList.toggle('on', x === b));
}));
function loadFromEditor() {
  const text = ta.value;
  if (!text.trim()) { $('status').textContent = 'MMLが空です'; return false; }
  loadMMLText(text, editorFileName || '貼り付けMML', 'paste');
  return !!current;
}
function loadAndPlay() { if (loadFromEditor()) $('play').click(); }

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
function loadMMLText(text, name, source) {
  let compiled;
  try {
    compiled = compileSong(text);
  } catch (e) {
    current = null;
    renderInfo();
    $('diag').innerHTML = `<div class="err">⚠ コンパイルエラー${e.line ? `（${e.line}行目）` : ''}: ${e.message}</div>`;
    $('status').textContent = '読み込みに失敗しました';
    log(`⚠ ${name}: コンパイルエラー${e.line ? `（${e.line}行目）` : ''}: ${e.message}`);
    if (e.line && source !== 'preset') markErrorLine(e.line);
    return;
  }
  restoreUserGains(text);
  current = {
    name, source,
    song: compiled.song, built: compiled.built,
    sampleData: {}, missing: [], status: [],
  };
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
  const box = $('presets');
  box.innerHTML = '';
  $('presetSection').style.display = '';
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
$('loadText').addEventListener('click', loadFromEditor);
$('loadDemo').addEventListener('click', async () => {
  try {
    const text = await (await fetch('demo.mml')).text();
    editorFileName = 'demo.mml'; // demo.mml is UTF-8 (fetch().text())
    editorEncoding = 'utf-8';
    renderEditorFileName();
    ta.value = text;
    renderEditor();
    loadMMLText(text, 'デモMML', 'paste');
  } catch (e) {
    log('⚠ デモ読込失敗: ' + e.message);
    $('status').textContent = 'デモの読み込みに失敗しました';
  }
});
$('mmlFile').addEventListener('change', async (e) => {
  const files = [...e.target.files];
  e.target.value = '';
  if (files.length) await loadFiles(files);
});
$('sampleFiles').addEventListener('change', async (e) => {
  await addSampleFiles(e.target.files);
  e.target.value = '';
});
const dz = $('dropZone');
for (const ev of ['dragenter', 'dragover']) dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.add('over'); });
for (const ev of ['dragleave', 'drop']) dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.remove('over'); });
dz.addEventListener('drop', async (e) => { await loadFiles([...e.dataTransfer.files]); });
// The editor pane itself is a drop target too (developer request,
// 2026-12-22): dropping an .mml on the editor loads it there.
const edPane = $('editor');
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
$('downloadMml').addEventListener('click', () => {
  if (!ta.value.trim()) { log('⚠ ダウンロードするMMLがエディタにありません'); return; }
  const name = editorFileName || 'song.mml';
  const bytes = editorMmlBytes();
  downloadBlob(new Blob([bytes], { type: 'text/plain' }), name);
  log(`⬇ MMLをダウンロードしました: ${name}（Shift_JIS / CRLF, ${bytes.length} バイト）`);
});
// The editor MML plus exactly the samples the current song uses
// (the ● ones), as one store-format ZIP (src/zip-store.js).
$('downloadBundle').addEventListener('click', () => {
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
  await ctx.audioWorklet.addModule('worklet.js?v=v11');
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
    if (d.type === 'ended') { $('status').textContent = '終了'; }
    if (d.type === 'looped') log('↩ ループしました');
    if (d.type === 'missing') log('⚠ サンプル未デコード: ' + d.file);
    if (d.type === 'note') log('ℹ ' + d.msg);
  };
}

$('play').addEventListener('click', async () => {
  if (!current) return;
  if (!ctx) ctx = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: 44100 });
  await ctx.resume();
  await ensureNode();
  if (!ensureNode.wasmBinary) {
    try { ensureNode.wasmBinary = await (await fetch('ymfm.wasm?v=v11')).arrayBuffer(); }
    catch { ensureNode.wasmBinary = null; }
  }
  if (!ensureNode.fmgenWasmBinary) {
    try { ensureNode.fmgenWasmBinary = await (await fetch('fmgen.wasm?v=v11')).arrayBuffer(); }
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
});
$('stop').addEventListener('click', () => {
  if (node) node.port.postMessage({ type: 'stop' });
  $('status').textContent = '停止';
});
$('vol').addEventListener('input', () => { if (gainNode) gainNode.gain.value = $('vol').value / 100; });

renderEditor();
loadPresets();
