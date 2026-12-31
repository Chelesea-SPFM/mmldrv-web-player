// Builds the op streams for ALL modules of a song. The worklet
// consumes ONE STREAM PER CHANNEL (built.channelOps, each with its
// own playback position and loop point — the genuine driver's
// per-channel looping), plus built.setupOps (module-level one-shot
// ops such as the YM2608 0x29 mode write). built.ops remains the
// tick-sorted merge of everything, kept for the compile fingerprint
// and offline tools.
import { YM2151Driver, OPM_CLOCK } from './ym2151.js?v=v36';
import { YM2608Driver } from './ym2608.js?v=v36';
import { YM2203Driver, YM2610Driver, SSGDriver } from './opn-family.js?v=v36';
import { SPWDriver } from './spw.js?v=v36';

// Append without spreading: a single channel can legitimately hold
// several hundred thousand ops (per-tick tone movement over a long
// song — ys2_02 M1:3 has 271,892), and `push(...ops)` overflows the
// argument/stack limit (RangeError around 130k elements in V8),
// which made such songs fail to load at all (v35). Chunked spread
// keeps the speed and removes the ceiling.
export function pushAll(target, items) {
  const CHUNK = 8192;
  for (let i = 0; i < items.length; i += CHUNK) {
    target.push(...items.slice(i, i + CHUNK));
  }
  return target;
}

export function buildSongOps(song) {
  const modules = [];
  const allOps = [];
  const setupOps = []; // module-level one-shot ops (not part of any
  // channel's data): the YM2608 0x29 mode writes below. The worklet
  // fires them once at playback start; they never loop.
  const channelOps = []; // per-channel op lists (same objects' shape as
  // the merged stream, before interleaving), aligned with the channels
  // that produced ops. The worklet plays these as independent
  // per-channel streams (genuine per-channel looping); FM register
  // ops carry no `ch` field, so the merged stream cannot be split
  // back apart — this per-channel view is the source of truth.
  const perModule = {};
  // YM2151 chip clocks follow the genuine Internal interface's slot
  // order (docs/SOFT_REF.md): the first YM2151 module (lowest module
  // number) runs at 4 MHz, any further YM2151 module at
  // 3.579545 MHz. The clock selects the driver's m_iToneOffset
  // (genuine setToneNo clock compensation) and is reported in the
  // module info so the core factories use the same clock.
  const ym2151Modules = Object.keys(song.modules)
    .filter(m => (song.modules[m] || '').toUpperCase() === 'YM2151')
    .map(Number).sort((a, b) => a - b);
  const clockFor2151 = (mod) => (ym2151Modules.indexOf(mod) === 0 ? 4000000 : OPM_CLOCK);
  for (const ch of song.channels) {
    const chip = (song.modules[ch.module] || '').toUpperCase();
    let driver;
    if (chip === 'YM2151') driver = new YM2151Driver(ch.module, clockFor2151(ch.module));
    else if (chip === 'YM2608') driver = new YM2608Driver(ch.module);
    else if (chip === 'YM2203') driver = new YM2203Driver(ch.module);
    else if (chip === 'YM2610') driver = new YM2610Driver(ch.module);
    else if (chip === 'SSG') driver = new SSGDriver(ch.module);
    else if (chip === 'SPW' || chip === 'SPPCM') driver = new SPWDriver(ch.module);
    else {
      (song.diagnostics.unsupported['module:' + chip] ||= 0);
      song.diagnostics.unsupported['module:' + chip]++;
      continue;
    }
    let chanOps;
    try {
      chanOps = driver.compileChannel(ch, song, song.diagnostics);
    } catch (e) {
      // Attribute driver-level failures to the channel's first source
      // line (set by the compiler) when nothing better is available.
      if (e && typeof e === 'object' && e.line === undefined && ch.firstLine) e.line = ch.firstLine;
      throw e;
    }
    const ops = chanOps.map(o => ({ ...o, module: ch.module, chip }));
    channelOps.push({ module: ch.module, ch: ch.ch, ops });
    perModule[ch.module] = perModule[ch.module] || { chip, ops: 0, notes: 0, channels: new Set() };
    perModule[ch.module].ops += ops.length;
    perModule[ch.module].notes += ch.events.filter(e => e.type === 'note').length;
    perModule[ch.module].channels.add(ch.ch);
    pushAll(allOps, ops);
  }
  for (const [mod, info] of Object.entries(perModule)) {
    modules.push({ module: +mod, chip: info.chip, ops: info.ops, notes: info.notes, channels: [...info.channels].sort((a, b) => a - b), ...(info.chip === 'YM2151' ? { clock: clockFor2151(+mod) } : {}) });
    // YM2608: register 0x29 bit7 selects 6-channel mode. Without it,
    // part-II FM channels (4-6) are muted (real hardware behaviour;
    // ymfm models it via its IRQ-enable/mode register, reset value
    // 0x1f = 3ch mode). Emit once per module at tick 0. The JS fallback
    // core ignores 0x29, so this is safe for both cores.
    if (info.chip === 'YM2608') {
      const op = { tick: 0, module: +mod, chip: info.chip, addr: 0x29, data: 0x80 };
      allOps.push(op);
      setupOps.push(op);
    }
    // YM2610: ADPCM-A total level initialises to 63
    // (MdlDrvYM2610::initialize writes 0x101 = 63 via
    // setRhythmVolume(127)); the OPNBCore adapter defaults to 63
    // as well, this write makes the stream self-describing.
    if (info.chip === 'YM2610') {
      const op = { tick: 0, module: +mod, chip: info.chip, addr: 0x101, data: 63 };
      allOps.push(op);
      setupOps.push(op);
    }
  }
  allOps.sort((a, b) => a.tick - b.tick);
  return { ops: allOps, modules, totalTicks: song.totalTicks, tempoMap: song.tempoMap, title: song.title, channelOps, setupOps };
}
