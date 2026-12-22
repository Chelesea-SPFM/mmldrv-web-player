// Per-song module mix gains, fitted against the reference recordings
// the user provided (YouTube) — see docs/BALANCE.md for method, the
// before/after band tables, and tools/balance-fit.py for reproduction.
//
// Keyed by module signature (chip names in module order) because the
// worklet init message does not carry the song title. Values are
// amplitude gains in the RAW core-output domain (i.e. before the
// per-file peak normalization that tools/render-test2.mjs applies
// when writing module WAVs), and include the preview peak factor, so
// the player mix matches the song's approved preview file in both
// proportion and peak. Songs without an entry play at unity gain.
export const MIX_GAINS = {
  // VALKEN (VALKEN_1_INTERNAL): M1 YM2151 / M2 YM2608 / M3 SPW
  // 2026-12-22 FINAL (user-approved): pitchstd-generation staging.
  // Preview-relative gains M1 -0.36 / M2 -1.09 / M3 +6.09 dB
  // (= pitchstd fit -0.86/-0.59/+7.09, SPW -1 dB per user, FM plan A
  // + fmbal fine-tune M1 +0.5 / M2 -0.5), folded with the approved
  // preview's peak factor 0.2863 (float-mix peak 3.3183 -> 0.95).
  // Matches build/preview_valken_pitchstd_fmbal.wav; see
  // docs/BALANCE.md "VALKEN FMモジュールバランス再検討 fmbal" and
  // WORKLOG 2026-12-22 "VALKEN 確定・プレイヤー反映".
  'YM2151,YM2608,SPW': { 1: 0.2747, 2: 0.2525, 3: 0.5772 },
  // HYDDRA (HYDDRA_INTERNAL): M1 YM2151 / M2 YM2608 / M3 SPW / M4 YM2151 / M5 YM2608
  // 2026-12-22 FINAL (user-approved): hybal staging on the
  // r192-fixed stems. Preview-relative gains M1 -4.24 / M2 -0.40 /
  // M3 +9.44 / M4 -1.98 / M5 -2.85 dB (hybal fit, computed on the
  // pre-fix stems; the fixed-stem re-fit differed by >1 dB on every
  // module, so per the approval rule the auditioned values were
  // kept unchanged -- see build/hybal_fixcheck.json), folded with
  // the approved preview's peak factor 0.3387 (float-mix peak
  // 4.6747 -> x0.6 peak 2.8048 -> 0.95). The gains reproduce
  // build/preview_hyddra_hybal_fixed.wav (reconstruction max
  // 3.4 LSB). Caveat: that preview's YM2151 stems carry the
  // exp-tool pitch shift double-applied (-12 st vs genuine);
  // the player path plays the genuine pitch instead (KC/KF
  // residual 0 vs the genuine capture). Gains are unaffected.
  // See docs/BALANCE.md "HYDDRA 確定・プレイヤー反映" and
  // WORKLOG 2026-12-22 "HYDDRA 確定・プレイヤー反映".
  'YM2151,YM2608,SPW,YM2151,YM2608': { 1: 0.2079, 2: 0.3234, 3: 1.0044, 4: 0.2698, 5: 0.2438 },
};

// Per-song SSG-only trim (dB), applied INSIDE the YM2608 modules
// listed (the module gain above applies to FM+SSG together; this
// trims only the SSG component). HYDDRA: user auditioned the
// stem-synthesised candidates and approved SSG -2 dB on M2/M5
// (build/preview_hyddra_ssgtrim_m2db.wav, 2026-12-22; see WORKLOG
// "HYDDRA SSGトリム -2dB プレイヤー反映"). The player realises it
// in YM2608FmgenCore via a parallel SSG-only chip instance
// (core.ssgTrim, linear). VALKEN has no entry: its SSG stays as
// approved.
export const MIX_SSG_TRIM_DB = {
  'YM2151,YM2608,SPW,YM2151,YM2608': { 2: -2, 5: -2 },
};

// modules: built.modules -> Map(module -> linear SSG trim) or null
export function ssgTrimFor(modules) {
  const sig = modules.map(m => m.chip).join(',');
  const table = MIX_SSG_TRIM_DB[sig];
  if (!table) return null;
  const out = new Map();
  for (const m of modules) {
    if (table[m.module] !== undefined) out.set(m.module, Math.pow(10, table[m.module] / 20));
  }
  return out.size ? out : null;
}

// modules: built.modules ([{module, chip, ...}]) -> Map(module -> gain) or null
export function mixGainsFor(modules) {
  const sig = modules.map(m => m.chip).join(',');
  const table = MIX_GAINS[sig];
  if (!table) return null;
  const out = new Map();
  for (const m of modules) {
    if (table[m.module] !== undefined) out.set(m.module, table[m.module]);
  }
  return out.size ? out : null;
}
