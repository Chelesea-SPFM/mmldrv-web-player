// Pop-out editor window state machine (2026-12-23, v13 fix).
//
// 「別窓で開く」 moves the whole editor block (#editorDock: font
// row + find panel + editor) into a popup window's document. There
// is exactly ONE editor instance — the same nodes live in whichever
// document hosts the dock — so editing in either window is
// inherently in sync (no message passing, no conflicts).
//
// Why this module exists — the v12 bug "別窓を×で閉じた後、もう
// 一度開けない":
//   v12 kept the pop-out state implicit in four places (editorWin,
//   editorWinPoll, popoutBtn.disabled, placeholder display) and the
//   ONLY way back to "docked" was dockEditorBack(), fired solely by
//   a 400 ms poll. Tracing that code shows the second click can
//   only happen AFTER dockEditorBack() ran (the button stays
//   disabled until it re-enables it, and it nulls editorWin before
//   doing so) — so at the second click every JS-side flag was
//   already clean, and the reopen died inside window.open itself:
//   every open reused the SAME window name ('mmldrvEditorWindow')
//   with an empty URL. Once the user closes a named popup with ×,
//   the name stays bound to the dead browsing context and a later
//   same-name window.open can hand back an already-closed window
//   instead of a fresh visible one. v12 never checked the returned
//   window, moved the dock into the dead document, and let the poll
//   silently dock it back — click → nothing, forever.
//   (The exact browser-internal behaviour of a reused name is not
//   reproducible headlessly; tools/verify-popout.mjs models it with
//   a stub and shows the old pattern failing and this one passing.)
//
// This module therefore makes the state machine explicit and
// removes the whole failure class:
//   - states: 'docked' | 'open', one owner for every transition;
//   - a FRESH window name on every open (namePrefix + sequence), so
//     a dead named target can never be reused;
//   - a dead-on-arrival check: if the returned window is already
//     closed, abort WITHOUT touching the dock or the button;
//   - stale recovery: open() while 'open' but the window is dead
//     (poll has not noticed yet) performs a full reset first, then
//     opens fresh — and never leaks the previous poll interval;
//   - an exception-safe reset: refs, flags and the button are
//     restored BEFORE the DOM move, and the move itself is wrapped,
//     so no failure can wedge the button disabled;
//   - close detection via the popup's beforeunload (deferred check)
//     with the poll kept as a backstop; at most one poll ever runs.
//
// Pure state machine with injected DOM/window/timer dependencies
// (same pattern as editor-search.js), so the open → close → reopen
// sequences are verifiable headlessly (tools/verify-popout.mjs).
// The app.js wiring supplies the real window.open, the elements,
// and decorateWindow (title + cloned styles + resize hook).

export function createEditorPopout(deps) {
  const {
    openWindow,        // (name) => window-like | null
    dockEl,            // #editorDock (moved between documents)
    placeholderEl,     // #editorPlaceholder (stays in the main document)
    popoutBtn,         // #popoutEditor
    decorateWindow,    // (win) => void: title, styles, resize hook
    onOpened = () => {},   // after a successful pop-out
    onDocked = () => {},   // after the dock is back in the main page
    onBlocked = () => {},  // window.open returned null (popup blocker)
    onDead = () => {},     // window.open returned an already-closed window
    onError = () => {},    // setup threw midway (window closed, state reset)
    setIntervalFn = (fn, ms) => setInterval(fn, ms),
    clearIntervalFn = (id) => clearInterval(id),
    setTimeoutFn = (fn, ms) => setTimeout(fn, ms),
    pollMs = 400,
    namePrefix = 'mmldrvEditorWindow',
  } = deps;

  let state = 'docked'; // 'docked' | 'open'
  let win = null;
  let pollId = null;
  let openSeq = 0;

  function stopPoll() {
    if (pollId !== null) { clearIntervalFn(pollId); pollId = null; }
  }
  function startPoll() {
    stopPoll(); // never two polls: the v12 stale path leaked one
    pollId = setIntervalFn(checkClosed, pollMs);
  }
  function checkClosed() {
    if (state === 'open' && (!win || win.closed)) dockBack();
  }

  // Restore every piece of JS/UI state to "docked". Deliberately
  // ordered: refs and flags first, the button re-enabled BEFORE any
  // DOM surgery, so nothing that throws later can wedge the UI.
  function resetToDocked() {
    stopPoll();
    win = null;
    state = 'docked';
    popoutBtn.disabled = false;
    placeholderEl.style.display = 'none';
  }

  // Move the dock back next to the placeholder and return to the
  // docked state. Idempotent and exception-safe: whatever fails,
  // the state and the button are already reset by resetToDocked().
  function dockBack() {
    const w = win;
    resetToDocked();
    try {
      const parent = placeholderEl.parentNode;
      if (parent) parent.insertBefore(dockEl, placeholderEl);
    } catch { /* dock node is still referenced; state is consistent */ }
    if (w && !w.closed) { try { w.close(); } catch { /* already gone */ } }
    onDocked();
  }

  // Returns 'opened' | 'focused' | 'blocked' | 'dead' | 'error'.
  function open() {
    if (state === 'open') {
      if (win && !win.closed) {
        try { win.focus(); } catch { /* focus is best-effort */ }
        return 'focused';
      }
      // The window died and the poll has not noticed yet: reset
      // fully (dock back, interval cleared, button restored) and
      // fall through to a fresh open instead of overwriting the
      // stale reference the way v12 did.
      dockBack();
    }
    openSeq += 1;
    // A fresh name on EVERY open: never reuse the name of a window
    // the user already closed (the v12 root cause).
    const name = `${namePrefix}-${openSeq}`;
    let w = null;
    try { w = openWindow(name); } catch { w = null; }
    if (!w) { onBlocked(); return 'blocked'; }
    if (w.closed) {
      // Dead on arrival: do NOT move the dock into a dead document
      // (v12 did, and the poll then silently undid it — the user
      // just saw "nothing happens"). State stays docked.
      try { w.close(); } catch { /* noop */ }
      onDead();
      return 'dead';
    }
    win = w;
    state = 'open';
    try {
      decorateWindow(w);
      w.document.body.appendChild(dockEl); // adoptNode: same nodes, new document
    } catch (e) {
      try { w.close(); } catch { /* noop */ }
      dockBack();
      onError(e);
      return 'error';
    }
    popoutBtn.disabled = true;
    placeholderEl.style.display = '';
    try {
      // ×-close fires beforeunload on the popup before `closed`
      // flips; re-check on a zero timer so detection is prompt
      // even when the poll is throttled in a background tab. The
      // poll below remains as the backstop.
      w.addEventListener('beforeunload', () => setTimeoutFn(checkClosed, 0));
    } catch { /* poll backstop still applies */ }
    startPoll();
    onOpened(w);
    return 'opened';
  }

  return {
    open,
    close: dockBack, // 「この画面に戻す」 button
    checkClosed,     // exposed for tests / external nudges
    getState: () => state,
    getWindow: () => win,
  };
}
