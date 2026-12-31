/**
 * meSpeak (Modular eSpeak) engine adapter: an optional, pure-JS, fully offline
 * formant synth that adds variety (Klatt voices, croak, whisper, m/f variants)
 * on top of the SAM baseline.
 *
 * It runs in a worker (./mespeakWorker) that is replaced every so often, because
 * meSpeak 2.0.2 wears out. Its `free` does nothing, each utterance takes about
 * 645 KB whatever its length, and it has 50 MB: the 80th call finds none left,
 * spins for up to half a minute and fails, and so does every call after it. Its
 * own code for starting afresh is never reached. A worker also keeps the page
 * moving while it speaks, which can take a good part of a second.
 *
 * `speak(text, { rawdata: true, ... })` returns a plain ArrayBuffer holding an
 * 8-bit-PCM WAV instead of playing it. The config and the English voice ship as
 * JSON inside the package and are bundled, so this works offline.
 *
 * Param mapping (VoiceParams use 0..255 SAM-style ranges):
 *   pitch 0..255  ->  meSpeak pitch 0..100   (round(pitch / 255 * 100); meSpeak
 *                     default is 50. Higher means a higher voice, the opposite
 *                     of SAM, where higher pitch means a lower voice. Each
 *                     engine keeps its own feel.)
 *   speed 0..255  ->  meSpeak speed 80..400 words/min  (linear; meSpeak default
 *                     is 175 wpm. Clamped into eSpeak's usable range so the
 *                     extremes stay intelligible.)
 *   amplitude fixed at 100; wordgap left at default 0.
 *   variant: passed through verbatim (klatt/klatt2/klatt3/croak/whisper, m1-m7, f1-f5).
 */

import type { TTSEngine, Utterance, SynthResult, EngineCapabilities } from './types';
import { stripWavHeader } from '../util/wav';
import { writeChannel } from '../util/audio';
import { normalizeForEspeak } from './normalize';
import type { Answer, Ask, MeSpeakOptions } from './mespeakWorker';
import workerUrl from './mespeakWorker?worker&url';

/** One running copy of meSpeak. */
export interface Speaker {
  speak(text: string, opts: MeSpeakOptions): Promise<ArrayBuffer | null>;
  close(): void;
}

/** Utterances asked of one worker before it is replaced. The 80th would fail. */
const UTTERANCES_PER_WORKER = 60;
/** Far longer than the longest text takes, so only a stuck worker reaches it. */
const NO_ANSWER_MS = 60_000;

const DEFAULT_VARIANT = 'klatt';

/** pitch 0..255 -> meSpeak 0..100 (default 50). */
function mapPitch(pitch: number): number {
  const p = Math.max(0, Math.min(255, pitch));
  return Math.round((p / 255) * 100);
}

/** speed 0..255 -> meSpeak words/min, clamped to eSpeak's usable 80..400 range. */
function mapSpeed(speed: number): number {
  const s = Math.max(0, Math.min(255, speed));
  return Math.round(80 + (s / 255) * (400 - 80));
}

export class MespeakEngine implements TTSEngine {
  readonly id = 'mespeak' as const;
  readonly label = 'eSPEAK // KLATT FORMANT';
  readonly caps: EngineCapabilities = {
    phonemes: false,
    params: ['pitch', 'speed'],
    variants: ['klatt', 'klatt2', 'klatt3', 'croak', 'whisper', 'm1', 'm3', 'f1', 'f3'],
  };
  ready = false;

  private speaker: Promise<Speaker> | null = null;
  /** Utterances asked of the current speaker. */
  private asked = 0;
  /** Settles when the utterance before has, so that they go one at a time. */
  private turn: Promise<unknown> = Promise.resolve();

  constructor(
    private ctx: AudioContext,
    private connect: () => Promise<Speaker> = openWorker,
  ) {}

  /** Resolves once meSpeak can speak; throws on failure. Safe to call repeatedly. */
  async load(): Promise<void> {
    await this.current();
    this.ready = true;
  }

  /** The speaker in use, started if there is none. A failed start is forgotten, so that it can be retried. */
  private current(): Promise<Speaker> {
    if (this.speaker) return this.speaker;
    const starting = this.connect();
    this.speaker = starting;
    this.asked = 0;
    starting.catch(() => {
      if (this.speaker === starting) this.speaker = null;
    });
    return starting;
  }

  /** Close the speaker in use and start another, ready for the next utterance. */
  private replace(old: Speaker): void {
    old.close();
    this.speaker = null;
    void this.current();
  }

  private say(text: string, opts: MeSpeakOptions): Promise<ArrayBuffer | null> {
    const said = this.turn.then(async () => {
      const speaker = await this.current();
      this.asked++;
      try {
        const wav = await within(NO_ANSWER_MS, speaker.speak(text, opts));
        if (this.asked >= UTTERANCES_PER_WORKER) this.replace(speaker);
        return wav;
      } catch (err) {
        // Whatever went wrong may have left it unusable.
        this.replace(speaker);
        throw err;
      }
    });
    this.turn = said.catch(() => {});
    return said;
  }

  async synthesize(u: Utterance): Promise<SynthResult> {
    if (!this.ready) {
      throw new Error('MespeakEngine.synthesize called before load()');
    }

    const variant = u.params.variant ?? DEFAULT_VARIANT;
    // Lowercased so eSpeak reads all-caps words instead of spelling the common
    // initialisms among them out letter by letter. See ./normalize.
    const raw = await this.say(normalizeForEspeak(u.text), {
      rawdata: true,
      variant,
      pitch: mapPitch(u.params.pitch),
      speed: mapSpeed(u.params.speed),
      amplitude: 100,
    });

    if (!raw || !(raw instanceof ArrayBuffer) || raw.byteLength <= 44) {
      throw new Error(`meSpeak failed to synthesize: "${u.text}"`);
    }

    // Parse the WAV here rather than with decodeAudioData. meSpeak's multipart
    // path (long text) can emit WAV header fields (data size, and occasionally a
    // corrupt fmt chunk) that make the browser decoder compute a bogus, zero or
    // over-large frame count and throw "Invalid array length". stripWavHeader
    // clamps the data length and guards channel count and rate.
    const decoded = stripWavHeader(raw);
    if (!decoded || decoded.pcm.length === 0) {
      throw new Error(`meSpeak produced an undecodable buffer: "${u.text}"`);
    }
    // Keep the sample rate inside AudioBuffer's valid range (meSpeak gives about 22050).
    const sr =
      decoded.sampleRate >= 3000 && decoded.sampleRate <= 384000 ? decoded.sampleRate : 22050;
    const buf = this.ctx.createBuffer(1, decoded.pcm.length, sr);
    writeChannel(buf, 0, decoded.pcm);
    return { buffer: buf };
  }
}

/** `answer`, or a rejection if it takes longer than `ms`. */
function within<T>(ms: number, answer: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('meSpeak: no answer')), ms);
  });
  return Promise.race([answer, late]).finally(() => clearTimeout(timer));
}

/** Where to start workers from, once the script has been fetched. */
let script: Promise<string> | null = null;

/**
 * The worker's script, fetched once and kept as a blob. Later workers start from
 * the copy, because by then the file may be gone from the site: a new release
 * names it differently and the service worker drops the old one. The dev server
 * serves separate modules, which only load from their own addresses.
 */
function workerScript(): Promise<string> {
  if (import.meta.env.DEV) return Promise.resolve(workerUrl);
  script ??= fetch(workerUrl).then(async (res) => {
    if (!res.ok) throw new Error(`meSpeak: HTTP ${res.status}`);
    return URL.createObjectURL(new Blob([await res.text()], { type: 'text/javascript' }));
  });
  script.catch(() => {
    script = null;
  });
  return script;
}

async function openWorker(): Promise<Speaker> {
  const worker = new Worker(await workerScript(), {
    type: import.meta.env.DEV ? 'module' : 'classic',
  });
  /** The worker's next message. Only one is ever awaited at a time. */
  const answer = (): Promise<Answer> =>
    new Promise((resolve, reject) => {
      worker.onmessage = (event: MessageEvent<Answer>) => resolve(event.data);
      worker.onerror = (event) => reject(new Error(event.message || 'meSpeak: worker failed'));
    });
  try {
    await within(NO_ANSWER_MS, answer());
  } catch (err) {
    worker.terminate();
    throw err;
  }
  return {
    speak: async (text, opts) => {
      const reply = answer();
      worker.postMessage({ text, opts } satisfies Ask);
      const got = await reply;
      if ('error' in got) throw new Error(got.error);
      return 'wav' in got ? got.wav : null;
    },
    close: () => worker.terminate(),
  };
}
