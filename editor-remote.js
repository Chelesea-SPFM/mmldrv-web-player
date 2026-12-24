// Remote control between the pop-out editor and the main page
// (2026-12-24, v15).
//
// Why this exists: in the v14 design the pop-out editor
// (?editor=popup) was edit-only — its 「読み込む」 button ran a
// purely local compile whose every feedback surface (status
// line, song info, diagnostics, log) lives in sections the
// pop-out CSS hides, and whose result never reached the main
// page. The user reported it as 「読み込むボタンが効いてない」
// (the Load button does nothing) — correctly: from the user's
// seat, the click had no visible effect at all. The pop-out
// also had no way to hear the edit it was making.
//
// v15 turns the pop-out into a REMOTE CONTROL for the main
// page. Playback and sample resolution can only happen on the
// main page (the SPW samples and presets live in its
// sampleStore; the AudioContext/worklet live there too), so the
// pop-out's 読み込む / 再生 / 停止 buttons send COMMANDS over a
// BroadcastChannel and the main page executes them against its
// own state, then replies with a structured result the pop-out
// renders as a status line. No silent outcomes: every command
// resolves — with the executor's result, or with an explicit
// timeout result when no main page answers (the pop-out then
// says 「メイン画面が開いていません」 instead of doing nothing).
//
// Protocol (plain objects on the channel; `from` is the sender's
// clientId and is filtered exactly like src/editor-sync.js):
//   { kind: 'ping', from, id }                     — presence probe
//   { kind: 'pong', from, id }                     — executor alive
//   { kind: 'cmd', from, id, cmd, payload }        — cmd is
//     'load' | 'play' | 'stop'; payload carries the pop-out's
//     current { text, fileName, encoding } for load/play so the
//     main page compiles exactly what the pop-out shows, even
//     if a text-sync message is still in flight.
//   { kind: 'result', from, id, cmd, ok, ... }     — the
//     executor's structured outcome for the cmd with the same id.
//   { kind: 'playstate', from, playing, ... }      — broadcast
//     by the main page whenever its playback state changes
//     (started / stopped / ended), so every pop-out's buttons
//     track the main page without polling.
//
// The transport is injected ({ postMessage, onmessage }), so
// the protocol is verifiable headlessly with a fake bus
// (tools/verify-editor-remote.mjs). In the app it is a real
// BroadcastChannel named by editorRemoteChannelName(APP_VERSION)
// — separate from the text-sync channel so the two protocols
// never interleave on one onmessage handler, and versioned for
// the same stale-cache reason as the sync channel.

export function editorRemoteChannelName(version) {
  return `mmldrv-remote:${version}`;
}

export function createEditorRemote(deps) {
  const {
    channel,           // { postMessage(msg), onmessage (settable), close?() }
    clientId,          // unique per page instance
    onCommand = null,  // executor side: async (cmd, payload) => result object
    onPlayState = null, // controller side: (state) => void
    timeoutMs = 8000,  // command round-trip budget before "no answer"
    pingTimeoutMs = 1500,
  } = deps;

  let seq = 0;
  const pending = new Map(); // id -> { resolve, timer }

  function settle(id, value) {
    const p = pending.get(id);
    if (!p) return;
    pending.delete(id);
    clearTimeout(p.timer);
    p.resolve(value);
  }

  channel.onmessage = (ev) => {
    const msg = ev && ev.data;
    if (!msg || typeof msg !== 'object' || msg.from === clientId) return;
    if (msg.kind === 'ping') {
      // Only an executor answers presence probes; a controller
      // must never make another controller believe a main page
      // exists.
      if (onCommand) channel.postMessage({ kind: 'pong', from: clientId, id: msg.id });
      return;
    }
    if (msg.kind === 'pong') {
      settle(msg.id, { ok: true, pong: true });
      return;
    }
    if (msg.kind === 'result') {
      const { kind, from, id, ...result } = msg;
      settle(id, result);
      return;
    }
    if (msg.kind === 'playstate') {
      if (onPlayState) {
        const { kind, from, ...state } = msg;
        onPlayState(state);
      }
      return;
    }
    if (msg.kind === 'cmd') {
      if (!onCommand) return; // controllers never execute
      const { id, cmd, payload } = msg;
      Promise.resolve()
        .then(() => onCommand(cmd, payload || {}))
        .then((result) => {
          channel.postMessage({ kind: 'result', from: clientId, id, cmd, ...(result || { ok: true }) });
        })
        .catch((e) => {
          channel.postMessage({
            kind: 'result', from: clientId, id, cmd,
            ok: false, error: String((e && e.message) || e),
          });
        });
    }
  };

  function request(kind, fields, budgetMs) {
    // Request ids must be unique across ALL controllers, not
    // just per sender: results are broadcast to every pop-out,
    // so two pop-outs whose counters both start at 1 would
    // settle each other's requests (caught by
    // tools/verify-editor-remote.mjs). Prefixing the clientId
    // makes every id globally unique; a result for someone
    // else's id simply finds no pending entry here.
    const id = `${clientId}#${++seq}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        resolve({ ok: false, timeout: true, error: 'no-response' });
      }, budgetMs);
      pending.set(id, { resolve, timer });
      try {
        channel.postMessage({ kind, from: clientId, id, ...fields });
      } catch (e) {
        settle(id, { ok: false, error: String((e && e.message) || e) });
      }
    });
  }

  return {
    // Controller: send a command to the main page. Resolves with
    // the executor's result object, or { ok:false, timeout:true }
    // when no main page answered within timeoutMs.
    sendCommand(cmd, payload = {}) {
      return request('cmd', { cmd, payload }, timeoutMs);
    },
    // Controller: is a main page (executor) alive? Resolves true
    // on pong, false on timeout.
    async ping() {
      const r = await request('ping', {}, pingTimeoutMs);
      return !!(r && r.ok && r.pong);
    },
    // Executor: tell every controller the playback state changed.
    broadcastPlayState(state) {
      try {
        channel.postMessage({ kind: 'playstate', from: clientId, ...(state || {}) });
      } catch { /* channel gone: nothing to notify */ }
    },
    pendingCount: () => pending.size,
    dispose() {
      for (const id of [...pending.keys()])
        settle(id, { ok: false, error: 'disposed' });
      channel.onmessage = null;
      if (typeof channel.close === 'function') channel.close();
    },
  };
}
