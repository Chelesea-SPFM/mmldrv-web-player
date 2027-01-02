// Single source of truth for the player version (2026-12-23, v14;
// bumped per release — v15, v16, v17 and v18 on 2026-12-24, v19,
// v20, v21, v22, v23, v24, v25 and v26 on 2026-12-25, v27, v28
// and v29 on 2026-12-26, v30, v31, v32, v33 and v34 on 2026-12-27,
// v35 and v36 on 2026-12-31, v37 on 2027-01-02).
//
// The version string is shown on the page next to the title (the
// #appVersion span in index.html, filled in by app.js from this
// constant) so the user can always tell which edition is actually
// running — after the v4/v5/v6 cache-mix incidents and the v9
// stale-dist incident, "which version am I looking at?" must be
// answerable from the screen itself. The flat package's cache-bust
// query (?v=<version> on every module reference, applied by
// tools/build-public-flat.mjs) MUST use this same string; the
// build is invoked with it and tools/verify-public-flat.mjs checks
// that the shipped version.js and the ?v= query agree.
export const APP_VERSION = 'v37';
