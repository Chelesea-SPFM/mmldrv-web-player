// Per-song storage keys for the module volume sliders (v16).
//
// The bug this fixes (user report, 2026-12-24): "読み込むと
// モジュールバランスがいちいちリセットされる" — every (re)load
// reset the sliders. The v15-and-earlier key was a hash of the
// FULL MML TEXT, so the normal editing workflow — tune the
// balance, edit a note, press 読み込む again — produced a brand
// new key, restoreUserGains found nothing under it, and the
// sliders fell back to flat. The hash key also orphaned the saved
// entry on every edit (saves went to the newest key only).
//
// The fix: a song is identified by a STABLE identifier that does
// not change when the music data is edited —
//   1. the song title (the |"..." line), when the MML has one;
//   2. otherwise the file / preset name the text was loaded from
//      (the editor remembers it across edits);
//   3. otherwise (bare pasted text with no title and no file
//      name) the name placeholder plus the module signature, so
//      unrelated pastes do not share one balance slot.
// Loading NEVER resets the sliders by itself: it only restores
// whatever was saved under the current song's stable key (or
// nothing, for a song never tuned).
//
// Migration: balances saved by v15 and earlier live under the
// legacy full-text hash key. When a song has nothing under its
// stable key yet, loadSongGains falls back to the legacy key for
// the EXACT current text and, on a hit, adopts the values and
// re-saves them under the stable key, so a balance the user
// already tuned (e.g. on a preset's unedited text) survives the
// upgrade and every later edit.
//
// Pure module (storage is injected) so tools/verify-gain-
// persistence.mjs can exercise the whole flow headlessly.

export const GAIN_KEY_PREFIX = 'mmldrv-gains:';
const STABLE_PREFIX = GAIN_KEY_PREFIX + 'v2:';
// The placeholder name app.js uses for text pasted straight into
// the editor (no file was ever loaded for it).
export const PASTE_PLACEHOLDER_NAME = '貼り付けMML';

// The pre-v16 key: FNV-1a hash of the full text + its length.
// Kept ONLY so loadSongGains can migrate old entries; new saves
// never use it.
export function legacyGainKey(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return GAIN_KEY_PREFIX + (h >>> 0).toString(16) + ':' + text.length;
}

// modules: the compiled song's module list ([{module, chip}, ...]).
export function stableGainKey({ title, name, modules } = {}) {
  const t = (title || '').trim();
  if (t) return STABLE_PREFIX + 't:' + t;
  const n = (name || '').trim();
  if (n && n !== PASTE_PLACEHOLDER_NAME) return STABLE_PREFIX + 'n:' + n;
  const sig = (modules || []).map(m => `M${m.module}=${m.chip}`).join(',');
  return STABLE_PREFIX + 'n:' + (n || PASTE_PLACEHOLDER_NAME) + '|' + sig;
}

// Parse a stored JSON value into a clean {module: dB} map
// (finite numbers only, clamped to the slider range).
export function parseSavedGains(json) {
  const out = {};
  if (!json) return out;
  let saved;
  try { saved = JSON.parse(json); } catch { return out; }
  if (!saved || typeof saved !== 'object') return out;
  for (const [k, v] of Object.entries(saved))
    if (Number.isFinite(v)) out[k] = Math.max(-24, Math.min(24, v));
  return out;
}

// Resolve the gains for a song being loaded. Returns
// { key, gains, migrated }: `key` is the stable key the caller
// must keep using for later saves; `migrated` is true when the
// values came from a legacy hash key (they are then also written
// under the stable key). Storage errors propagate — the caller
// decides how to degrade (app.js treats gains as session-only).
export function loadSongGains(storage, song) {
  const key = stableGainKey(song);
  const own = parseSavedGains(storage.getItem(key));
  if (Object.keys(own).length) return { key, gains: own, migrated: false };
  if (typeof song.text === 'string') {
    const legacy = parseSavedGains(storage.getItem(legacyGainKey(song.text)));
    if (Object.keys(legacy).length) {
      storage.setItem(key, JSON.stringify(legacy));
      return { key, gains: legacy, migrated: true };
    }
  }
  return { key, gains: {}, migrated: false };
}

// Persist gains under a key obtained from loadSongGains. An empty
// map removes the entry (the song is back to flat = nothing to
// remember), mirroring the pre-v16 save semantics.
export function saveSongGains(storage, key, gains) {
  if (!key) return;
  if (gains && Object.keys(gains).length) storage.setItem(key, JSON.stringify(gains));
  else storage.removeItem(key);
}
