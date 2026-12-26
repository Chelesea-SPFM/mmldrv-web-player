// Player console remote between the main page and the pop-out
// player window (2026-12-25, v23).
//
// Why this exists: the v21 console redesign (cover + spectrum +
// channel monitor + big seek bar) made the main page very tall.
// The user asked for the player console to live in a pop-out
// window too — 「プレイヤーも別窓がいい」 — the same way the
// editor already does since v14/v15. So v23 moves the big
// console elements into a ?player=popup page instance and keeps
// only a compact transport bar on the main page.
//
// The design follows src/editor-remote.js exactly, because the
// constraints are the same: the audio engine, the samples and
// the compiled song live ONLY on the main page, so the pop-out
// is a remote control + display, never a second player. It
// sends play/stop COMMANDS (no MML text — the main page acts on
// the song IT has loaded), and the main page broadcasts STATE:
//   - 'state' (full): song info (name/title/modules/channel
//     layout/loop region/totals), play state, position. Sent on
//     load / play / stop / end and in reply to a pop-out's
//     'hello'.
//   - 'tick' (light, ~10 Hz while playing): position, 32 thinned
//     spectrum bands (0..255 ints) and per-channel activity
//     (0=off, 1=on, 2=hot). Small on purpose: the pop-out
//     interpolates the position locally between ticks.
//   - 'sample' (v25): the pop-out ASKS for a fresh tick. Until
//     v24 the hub sent ticks only from its requestAnimationFrame
//     visual loop — and on iPad the pop-out is a foreground tab
//     while the main page sits hidden in another tab, where rAF
//     never runs, so no tick ever left the main page and the
//     pop-out spectrum froze (user report, 2026-12-25). The
//     pop-out is the VISIBLE page, so its own timers/rAF run at
//     full rate: it now pulls a tick every ~150 ms while
//     playing, and the hub answers from the message handler —
//     message events are delivered to hidden pages, unlike rAF.
//     The hub additionally drives ticks from its AudioWorklet
//     progress messages and a plain interval (see app.js), so
//     the stream degrades in rate when throttled, never stops.
// Every command resolves — with the hub's result, or with an
// explicit timeout result when no main page answers (the pop-out
// then says 「メイン画面が開いていません」 instead of doing
// nothing). Request ids are prefixed with the clientId, exactly
// like the editor remote, so two pop-outs can never settle each
// other's requests.
//
// Protocol (plain objects on the channel; `from` is the sender's
// clientId and is filtered exactly like src/editor-remote.js):
//   { kind: 'ping', from, id }                  — presence probe
//   { kind: 'pong', from, id }                  — hub alive
//   { kind: 'hello', from }                     — a freshly
//     opened pop-out asks for the current full state.
//   { kind: 'cmd', from, id, cmd }              — cmd is
//     'play' | 'stop' (no payload: the main page's loaded song).
//   { kind: 'result', from, id, cmd, ok, ... }  — the hub's
//     structured outcome for the cmd with the same id.
//   { kind: 'state', from, ... }                — full state
//     broadcast by the hub (see app.js buildPlayerState).
//   { kind: 'tick', from, ... }                 — light periodic
//     broadcast while playing (see app.js buildPlayerTick).
//   { kind: 'sample', from }                   — controller
//     asks the hub for a fresh tick NOW (v25; fire-and-forget,
//     the answer is the ordinary 'tick' broadcast).
//   { kind: 'vol', from, value }               — master volume
//     broadcast (v29): the sender's master volume (0..100) is
//     now this. Every other instance APPLIES it to its own
//     volume controls (and to its gain, on the hub). Applying
//     a received value is not a user edit and never sends
//     anything back, so the broadcast cannot loop.
//   { kind: 'volset', from, value }            — a controller
//     asks the hub to set the master volume (v29). Only a hub
//     (an instance with onCommand) acts on it: it applies the
//     value and rebroadcasts 'vol' once, which is what every
//     window — the requester included — then applies. The full
//     state also carries masterVol, so a window opened later
//     learns the current value from the hub's 'state' reply.
//
// The transport is injected ({ postMessage, onmessage }), so
// the protocol is verifiable headlessly with a fake bus
// (tools/verify-player-remote.mjs). In the app it is a real
// BroadcastChannel named by playerRemoteChannelName(APP_VERSION)
// — a channel of its own, separate from BOTH the editor text
// sync (mmldrv-editor:) and the editor remote (mmldrv-remote:),
// so the three protocols can never interleave, and versioned
// for the same stale-cache reason as the others.

import { APP_VERSION } from './version.js?v=v29';

export const PLAYER_REMOTE_MODULE_VERSION = APP_VERSION;

export function playerRemoteChannelName(version) {
  return `mmldrv-player:${version}`;
}

// Master volumes travel as integers 0..100 (the slider's own
// unit). Anything else on the channel is clamped, never trusted.
export function clampMasterVolume(v) {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.min(100, Math.max(0, n)) : 100;
}

export function createPlayerRemote(deps) {
  const {
    channel,            // { postMessage(msg), onmessage (settable), close?() }
    clientId,           // unique per page instance
    onCommand = null,   // hub side: async (cmd) => result object
    onHello = null,     // hub side: () => void (a pop-out asked for state)
    onSample = null,    // hub side: () => void (a pop-out asked for a fresh tick, v25)
    onState = null,     // controller side: (state, kind) => void; kind is 'state' | 'tick'
    onVolume = null,    // (value, isRequest) => void (v29): 'vol'
                        // broadcasts arrive with isRequest=false on
                        // every instance; 'volset' arrives with
                        // isRequest=true on hubs only (onCommand set)
    timeoutMs = 8000,   // command round-trip budget before "no answer"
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
      // Only a hub answers presence probes; a controller must
      // never make another controller believe a main page exists.
      if (onCommand) channel.postMessage({ kind: 'pong', from: clientId, id: msg.id });
      return;
    }
    if (msg.kind === 'pong') {
      settle(msg.id, { ok: true, pong: true });
      return;
    }
    if (msg.kind === 'hello') {
      // Only the hub serves state; controllers ignore hellos.
      if (onHello) onHello();
      return;
    }
    if (msg.kind === 'sample') {
      // Only the hub answers sampling requests (v25); a
      // controller must never make another controller believe
      // ticks are being served.
      if (onSample) onSample();
      return;
    }
    if (msg.kind === 'vol') {
      // Master volume broadcast (v29): every instance applies
      // it. Applying never sends, so this cannot loop.
      if (onVolume) onVolume(clampMasterVolume(msg.value), false);
      return;
    }
    if (msg.kind === 'volset') {
      // Only a hub acts on a volume request (v29), exactly like
      // ping/sample: a controller must never make another
      // controller believe a hub applied its request. The hub
      // applies and rebroadcasts 'vol' (see app.js).
      if (onCommand && onVolume) onVolume(clampMasterVolume(msg.value), true);
      return;
    }
    if (msg.kind === 'result') {
      const { kind, from, id, ...result } = msg;
      settle(id, result);
      return;
    }
    if (msg.kind === 'state' || msg.kind === 'tick') {
      if (onState) {
        const { kind, from, ...state } = msg;
        onState(state, kind);
      }
      return;
    }
    if (msg.kind === 'cmd') {
      if (!onCommand) return; // controllers never execute
      const { id, cmd } = msg;
      Promise.resolve()
        .then(() => onCommand(cmd))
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
    // settle each other's requests (the editor remote learned
    // this in v15; see tools/verify-editor-remote.mjs).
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
    // the hub's result object, or { ok:false, timeout:true }
    // when no main page answered within timeoutMs.
    sendCommand(cmd) {
      return request('cmd', { cmd }, timeoutMs);
    },
    // Controller: is a main page (hub) alive? Resolves true on
    // pong, false on timeout.
    async ping() {
      const r = await request('ping', {}, pingTimeoutMs);
      return !!(r && r.ok && r.pong);
    },
    // Controller: ask the hub to broadcast its full state (sent
    // once on pop-out boot; the reply is the broadcast 'state',
    // which every controller receives).
    requestState() {
      try {
        channel.postMessage({ kind: 'hello', from: clientId });
      } catch { /* channel gone: the ping path reports it */ }
    },
    // Controller (v25): ask the hub to broadcast a fresh tick
    // now. Fire-and-forget — the reply is the ordinary 'tick'
    // broadcast, so there is nothing to settle and no pending
    // entry. The pop-out calls this from its own render loop
    // while playing: the pop-out is the visible page in exactly
    // the situation where the hub's rAF loop is suspended
    // (iPad tab model), and the request travels as a channel
    // message, which a hidden page still receives and answers.
    requestSample() {
      try {
        channel.postMessage({ kind: 'sample', from: clientId });
      } catch { /* channel gone: the ping path reports it */ }
    },
    // Hub: broadcast the full state (song info + play state).
    broadcastState(state) {
      try {
        channel.postMessage({ kind: 'state', from: clientId, ...(state || {}) });
      } catch { /* channel gone: nothing to notify */ }
    },
    // Hub: broadcast the light periodic tick (position /
    // spectrum / channel activity while playing).
    broadcastTick(tick) {
      try {
        channel.postMessage({ kind: 'tick', from: clientId, ...(tick || {}) });
      } catch { /* channel gone: nothing to notify */ }
    },
    // Any instance: broadcast "my master volume is now this"
    // (v29). Sent ONLY from genuine user edits of a volume
    // control; receivers apply silently, so no loop can form.
    broadcastVolume(value) {
      try {
        channel.postMessage({ kind: 'vol', from: clientId, value: clampMasterVolume(value) });
      } catch { /* channel gone: nothing to notify */ }
    },
    // Controller: ask the hub to set the master volume (v29).
    // Fire-and-forget — the hub's answering 'vol' broadcast is
    // what the requester applies, like requestSample's tick.
    sendVolume(value) {
      try {
        channel.postMessage({ kind: 'volset', from: clientId, value: clampMasterVolume(value) });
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
