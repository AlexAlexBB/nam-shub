/**
 * Per-pad gains, per-trigger voices, choke/overlap/skip, and panic.
 *
 * Every trigger builds a fresh source and its own envelope gain ("voice"):
 *
 *   src → voiceEnv → padGain → destination
 *
 * The pad gain is persistent (it carries pad volume); voices come and go. Choke
 * always ramps the VOICE envelope, never the pad gain, so chopping one instance
 * of a pad leaves any other instance of the same pad untouched.
 *
 * Bookkeeping, not callbacks, is the source of truth. A voice records `endTime`,
 * the moment it goes silent: `when + buffer.duration`, pulled in if it gets
 * choked. That single number is what `skip` consults and what lets the overlap
 * cap retire voices that have gone quiet. `onended` still removes voices and
 * disconnects their nodes when it fires, but nothing depends on it having
 * fired: triggers are scheduled ahead of the clock, so decisions about a future
 * `when` cannot wait for a callback that only arrives in real time.
 */

import type { PadId } from '../state';

export type RetriggerMode = 'cut' | 'overlap' | 'skip';

/** Choked voices fade to silence over this long, starting at the new trigger. */
export const CHOKE_FADE = 0.006;
/** Their source is stopped this long after the trigger, leaving the fade a margin. */
export const CHOKE_STOP = 0.02;
/** `overlap` ceiling: a trigger past this chokes the pad's oldest live voice. */
export const MAX_VOICES_PER_PAD = 4;

interface Voice {
  padId: PadId;
  src: AudioBufferSourceNode;
  env: GainNode;
  /**
   * When this voice goes silent: its start plus its buffer duration, pulled in
   * to the choke stop time if it gets choked. Only ever moves earlier.
   */
  endTime: number;
  choked: boolean;
  removed: boolean;
}

export class VoiceManager {
  /** Fires on 0→1 voices for a pad (`true`) and on its last voice leaving (`false`). */
  onPadPlaying: ((id: PadId, playing: boolean) => void) | null = null;

  private ctx: BaseAudioContext;
  private dest: AudioNode;
  private pads = new Map<PadId, GainNode>();
  private voices = new Map<PadId, Voice[]>();

  constructor(ctx: BaseAudioContext, dest: AudioNode) {
    this.ctx = ctx;
    this.dest = dest;
  }

  /** The pad's persistent gain node, created on first use. */
  ensurePad(padId: PadId): GainNode {
    let padGain = this.pads.get(padId);
    if (!padGain) {
      padGain = this.ctx.createGain();
      padGain.connect(this.dest);
      this.pads.set(padId, padGain);
    }
    return padGain;
  }

  /** Pad volume, ramped so slider drags don't click. */
  setPadGain(padId: PadId, value: number): void {
    this.ensurePad(padId).gain.setTargetAtTime(value, this.ctx.currentTime, 0.02);
  }

  /**
   * Schedule `buffer` on `padId` at context time `when`, applying the pad's
   * retrigger rule against whatever else is sounding there. Returns false only
   * when `skip` refused the trigger; the pad stays on the grid and fires again
   * at the next slot past the current phrase.
   */
  trigger(padId: PadId, buffer: AudioBuffer, when: number, mode: RetriggerMode = 'cut'): boolean {
    // A `when` already in the past would throw on start(); clamp it to now.
    const at = Math.max(when, this.ctx.currentTime);
    const padGain = this.ensurePad(padId);
    const before = this.voiceCountOf(padId);
    const live = this.pruneEnded(padId);
    // The retrigger rule answers to what is sounding at `at`, which for a hit
    // the scheduler booked ahead of the clock is later than now. A voice that
    // falls silent in between is no obstacle to it, but stays on the books
    // until it does, so a stop arriving first can still reach it.
    const sounding = live.filter((v) => v.endTime > at);

    if (mode === 'skip' && sounding.length > 0) {
      // Something on this pad is still audible at `at`.
      return false;
    }
    if (mode === 'cut') {
      for (const v of sounding) this.choke(v, at);
    } else if (mode === 'overlap') {
      // Choke oldest-first until adding this voice lands back inside the cap.
      const open = sounding.filter((v) => !v.choked);
      for (let i = 0; i <= open.length - MAX_VOICES_PER_PAD; i++) this.choke(open[i], at);
    }

    const env = this.ctx.createGain();
    env.gain.value = 1;
    env.connect(padGain);

    const src = this.ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(env);

    const voice: Voice = {
      padId,
      src,
      env,
      endTime: at + buffer.duration,
      choked: false,
      removed: false,
    };
    // Keep the source referenced until onended; iOS garbage-collects playing sources otherwise.
    src.onended = () => {
      this.removeVoice(voice);
      try {
        src.disconnect();
        env.disconnect();
      } catch {
        /* already disconnected */
      }
    };

    live.push(voice);
    src.start(at);
    this.notify(padId, before);
    return true;
  }

  /**
   * Choke every voice on a pad (transport stop, loop toggled off), overriding any
   * choke already scheduled on them.
   *
   * `when` schedules the *audio* tail only; the bookkeeping clears immediately, so
   * `voiceCountOf`/`activeCount` read 0 and the pad dims as soon as this returns.
   * That is what a transport stop wants. A caller that wants a stop to land at
   * the end of a bar must therefore not pass a future `when`, which would dim
   * the pad while it is still sounding. Schedule the call itself instead.
   */
  stopPad(padId: PadId, when = this.ctx.currentTime): void {
    const before = this.voiceCountOf(padId);
    const at = Math.max(when, this.ctx.currentTime);
    for (const v of [...(this.voices.get(padId) ?? [])]) {
      this.choke(v, at, true);
      this.detach(v);
    }
    this.notify(padId, before);
  }

  /** Panic: kill every voice on every pad, now. */
  panic(): void {
    for (const padId of [...this.voices.keys()]) this.stopPad(padId, this.ctx.currentTime);
  }

  /** Voices currently booked on a pad, choking-out ones included. */
  voiceCountOf(padId: PadId): number {
    return this.voices.get(padId)?.length ?? 0;
  }

  /** Voices booked across all pads. */
  activeCount(): number {
    let n = 0;
    for (const list of this.voices.values()) n += list.length;
    return n;
  }

  /**
   * Drop the pad's voices that have already gone silent and return the rest
   * (the pad's live array, so callers can push onto it).
   *
   * Measured against the audio clock now, never against a future trigger time.
   * A voice off the books is out of reach of `stopPad` and `panic`, so one
   * dropped because it would be silent by a hit booked a lookahead ahead plays
   * out the rest of its tail through STOP ALL.
   */
  private pruneEnded(padId: PadId): Voice[] {
    const now = this.ctx.currentTime;
    let list = this.voices.get(padId);
    if (!list) {
      list = [];
      this.voices.set(padId, list);
      return list;
    }
    for (const v of [...list]) {
      if (v.endTime <= now) this.detach(v);
    }
    return list;
  }

  /**
   * Ramp a voice's envelope to silence at `at` and stop its source after the fade.
   *
   * `force` re-chokes a voice whose choke is already scheduled. The scheduler
   * commits cuts up to a lookahead ahead of the clock, so a panic can arrive
   * while a voice is still at full volume with its ramp pinned to a future time;
   * without this, panic would leave it blaring until that ramp ran. The stop time
   * only ever moves earlier (a later `stop()` call would extend playback), so
   * bringing a choke forward can never resurrect a voice.
   */
  private choke(v: Voice, at: number, force = false): void {
    const stopAt = Math.min(v.endTime, at + CHOKE_STOP);
    if (v.choked && (!force || stopAt >= v.endTime)) return;
    v.choked = true;
    // Drop the superseded ramp, or it would restore full volume at its old time.
    if (force) v.env.gain.cancelScheduledValues(at);
    v.env.gain.setValueAtTime(v.env.gain.value, at);
    v.env.gain.linearRampToValueAtTime(0, at + CHOKE_FADE);
    try {
      v.src.stop(stopAt);
    } catch {
      /* already stopped */
    }
    v.endTime = stopAt;
  }

  /** Remove a voice from the books without announcing anything. */
  private detach(v: Voice): void {
    if (v.removed) return;
    v.removed = true;
    const list = this.voices.get(v.padId);
    const i = list?.indexOf(v) ?? -1;
    if (list && i >= 0) list.splice(i, 1);
  }

  /** Remove a voice and announce the pad going idle if it was the last one. */
  private removeVoice(v: Voice): void {
    if (v.removed) return;
    const before = this.voiceCountOf(v.padId);
    this.detach(v);
    this.notify(v.padId, before);
  }

  private notify(padId: PadId, before: number): void {
    const after = this.voiceCountOf(padId);
    if (before === 0 && after > 0) this.onPadPlaying?.(padId, true);
    else if (before > 0 && after === 0) this.onPadPlaying?.(padId, false);
  }
}
