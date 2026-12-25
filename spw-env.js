// SPPCM software envelope (MML E command on SPW channels) -- the
// original mmldrv2 state machine (chipdrv/mdldrvSPPCM.cpp pcmEnv),
// shared by the offline renderer and the AudioWorklet so both play
// the same envelope. env = [AR, DR, SL, SR, RR] in DRIVER field
// order: the genuine sequencer delivers the same permuted struct to
// SPPCM as to SSG (mmldrv.cpp MMLDRV_CMD_ENV reads the compiled
// stream as AR,DR,SR,RR,SL), and the compiler applies that
// conversion once for both (see compiler.js; docs/SSG_AUDIT.md,
// SSG envelope audit 2026-12-22).
// One action every dTimerInterval ticks of the driver tick (default
// 20, ~1 ms tick -> 20 ms; ESP unused in both songs):
//   step 1 (AR): vol += PARAM32[AR]; >= 127 -> step 2
//   step 2 (DR): vol -= DR; <= 127 - PARAM15[SL] -> step 3
//   step 3 (SR): vol -= SR; <= 0 -> step 4 (key-off also -> step 4)
//   step 4 (RR): RR == 15 -> vol = 0 at once; else
//                vol -= trunc((RR&15) * 127 / 15); <= 0 -> done
// Key-off in steps 1-2 jumps straight to step 4.
// QUIRK (source-faithful): unlike the SSG envelope, the SPPCM
// trigger does NOT reset the volume (the reset line is commented
// out in mdldrvSPPCM.cpp) -- a retrigger restarts at step 1 (AR)
// from whatever level the release had reached.
// The returned multiplier is envVol/127: the driver's output is
// pan * trunc(127 * envVol * chanVol / 127^2) * Master / 127^2,
// which is exactly envVol/127 times the no-envelope output.
import { ENV_PARAM32, ENV_PARAM15 } from './fm-core.js?v=v26';

export function createPcmEnv(env, intervalTicks = 20) {
  return {
    ar: env[0] & 31, dr: env[1], sl: env[2] & 15, sr: env[3], rr: env[4] & 15,
    vol: 0, step: 1, nextIn: 0,
    // ESP (v26): the step interval in seconds -- the genuine
    // dTimerInterval counts driver ticks (~1 ms each), default 20.
    interval: Math.max(1, intervalTicks || 20) / 1000,
  };
}

export function triggerPcmEnv(e) {
  e.step = 1;
  e.nextIn = 0;
  // volume intentionally NOT reset (see header)
}

// Advance the machine by dtSec seconds with the given key state;
// returns the gain multiplier envVol/127.
export function stepPcmEnv(e, keyOn, dtSec) {
  e.nextIn -= dtSec;
  while (e.nextIn <= 0 && e.step >= 1 && e.step <= 4) {
    switch (e.step) {
      case 1:
        if (keyOn) { e.vol += ENV_PARAM32[e.ar]; if (e.vol >= 127) { e.vol = 127; e.step = 2; } }
        else e.step = 4;
        break;
      case 2:
        if (keyOn) {
          e.vol -= e.dr;
          const tgt = 127 - ENV_PARAM15[e.sl];
          if (e.vol <= tgt) { e.vol = tgt; e.step = 3; }
        } else e.step = 4;
        break;
      case 3:
        if (keyOn) { e.vol -= e.sr; if (e.vol <= 0) { e.vol = 0; e.step = 4; } }
        else e.step = 4;
        break;
      case 4:
        if (e.rr === 15) { e.vol = 0; e.step = 5; }
        else {
          e.vol -= Math.trunc(e.rr * 127 / 15);
          if (e.vol <= 0) { e.vol = 0; e.step = 5; }
        }
        break;
    }
    e.nextIn += e.interval ?? 0.020;
  }
  return e.vol / 127;
}
