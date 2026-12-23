// Editor text synchronisation between the main page and the
// pop-out editor window (2026-12-23, v14).
//
// The pop-out editor is a SECOND page instance: 「別窓で開く」
// opens index.html itself with ?editor=popup, and that instance
// boots in editor-only mode. The two instances keep their editor
// text in sync over a BroadcastChannel (same origin), so an edit
// on either side appears on the other immediately. Neither side
// moves any DOM (the v12/v13 DOM-adoption design is gone — see
// docs in WORKLOG 2026-12-23 v14), so closing the pop-out can
// never break the main page.
//
// Protocol (all messages are plain objects on the channel):
//   { kind: 'hello', from }                          — a freshly
//     opened pop-out asks for the current state.
//   { kind: 'state', from, text, fileName, encoding } — the full
//     editor state. Sent in reply to 'hello' (by synced peers)
//     and on every local edit that changes the shared text.
//
// Rules that keep this loop-free and loss-free:
//   - Origin filter: a message whose `from` equals the receiver's
//     own clientId is ignored (BroadcastChannel never echoes to
//     the sending object itself, but several endpoints can share
//     one page in tests, and the filter makes the protocol safe
//     regardless of transport).
//   - Shared-text dedupe: each endpoint remembers the last text
//     it knows to be shared (sent or received). notifyEdit posts
//     ONLY when the text actually differs from that, so applying
//     a remote state and (redundantly) reporting it back is a
//     no-op — the echo dies here even if the app layer slips.
//     (The app layer also applies remote text WITHOUT dispatching
//     an 'input' event, so normally no echo is even attempted.)
//   - Sync gate: a pop-out starts UNSYNCED. While unsynced it
//     does not post edits and does not answer 'hello' — its
//     initial empty text must never overwrite the main page's
//     song. It becomes synced when the first 'state' arrives, or
//     when markSynced() is called (the app calls it on a timeout
//     for a pop-out opened without a main page, e.g. from a
//     bookmark; markSynced then broadcasts its state so any peer
//     converges). The main page starts synced: it owns the
//     initial state.
//
// The channel transport is injected ({ postMessage, onmessage }),
// so the protocol is verifiable headlessly with a fake bus
// (tools/verify-editor-sync.mjs). In the app it is a real
// BroadcastChannel named by editorChannelName(APP_VERSION) — the
// version in the name keeps a stale cached page of an older
// edition from cross-talking with a newer one.

export function editorChannelName(version) {
  return `mmldrv-editor:${version}`;
}

export function createEditorSync(deps) {
  const {
    channel,          // { postMessage(msg), onmessage (settable), close?() }
    clientId,         // unique per page instance
    initiallySynced = true,
    getState,         // () => { text, fileName, encoding }
    onRemoteState,    // ({ text, fileName, encoding }) => void
  } = deps;

  let synced = !!initiallySynced;
  let sharedText = null; // last text known shared; null = unknown

  function postState() {
    const s = getState();
    sharedText = s.text;
    channel.postMessage({
      kind: 'state', from: clientId,
      text: s.text, fileName: s.fileName ?? null, encoding: s.encoding ?? null,
    });
  }

  channel.onmessage = (ev) => {
    const msg = ev && ev.data;
    if (!msg || typeof msg !== 'object' || msg.from === clientId) return;
    if (msg.kind === 'hello') {
      // Only synced peers answer: an unsynced pop-out's state is
      // not authoritative yet and must not be served to anyone.
      if (synced) postState();
      return;
    }
    if (msg.kind === 'state') {
      const wasSynced = synced;
      synced = true;
      sharedText = msg.text;
      // Skip the callback when nothing would change locally
      // (duplicate / converging state): re-applying identical
      // text would needlessly reset the caret on the other side.
      const local = getState();
      if (!wasSynced || msg.text !== local.text || (msg.fileName ?? null) !== (local.fileName ?? null)) {
        onRemoteState({
          text: msg.text,
          fileName: msg.fileName ?? null,
          encoding: msg.encoding ?? null,
        });
      }
    }
  };

  return {
    // Report a local edit. Returns true when a message was
    // actually posted (false while unsynced, and false when the
    // text equals the last shared text — the echo/dedupe guard).
    notifyEdit(text, meta = {}) {
      if (!synced) return false;
      if (text === sharedText) return false;
      sharedText = text;
      channel.postMessage({
        kind: 'state', from: clientId, text,
        fileName: meta.fileName ?? null, encoding: meta.encoding ?? null,
      });
      return true;
    },
    // Ask peers for the current state (pop-out boot).
    requestState() {
      channel.postMessage({ kind: 'hello', from: clientId });
    },
    // Become synced without a peer answer and broadcast the
    // local state so any peer converges to it.
    markSynced() {
      if (synced) return;
      synced = true;
      postState();
    },
    isSynced: () => synced,
    dispose() {
      channel.onmessage = null;
      if (typeof channel.close === 'function') channel.close();
    },
  };
}
