/**
 * Kokoro engine adapter: an optional, heavy, network-dependent neural TTS that
 * yields a clean modern voice. It downloads an ONNX model (about 80 MB at
 * the q8 dtype used here) from the Hugging Face Hub on first use, so it cannot be
 * guaranteed offline. Failures propagate to the registry, which falls back to
 * SAM.
 *
 * The kokoro-js API used here (checked against kokoro-js 1.2.1, which ships its
 * own .d.ts):
 *   - `import { KokoroTTS } from 'kokoro-js'`
 *   - `KokoroTTS.from_pretrained(model_id, { dtype, device?, progress_callback? })`
 *     returns Promise<KokoroTTS>. `progress_callback` is transformers.js's
 *     ProgressInfo callback (status 'initiate'|'download'|'progress'|'done'|
 *     'ready', with file/progress fields on the download stages).
 *   - `tts.generate(text, { voice, speed? })` returns Promise<RawAudio>, where
 *     RawAudio exposes `.audio` (Float32Array) and `.sampling_rate` (number).
 *     The AudioBuffer is built directly from those, with no WAV round-trip.
 *
 * VoiceParams are intentionally not honored (caps.params is empty): Kokoro's
 * expressive prosody is driven by the chosen `voice`, not SAM-style pitch/throat
 * knobs, so voices are exposed as `variants` instead.
 *
 * `env.wasmPaths` is set before loading the model. Left alone,
 * @huggingface/transformers points the ONNX runtime at
 * `https://cdn.jsdelivr.net/npm/@huggingface/transformers@<version>/dist/`
 * (src/backends/onnx.js, at module-eval time), and onnxruntime-web then
 * `import()`s `<wasmPaths>ort-wasm-simd-threaded.jsep.mjs`. That cross-origin
 * script load is blocked in production by `script-src 'self' 'wasm-unsafe-eval'
 * blob:` in public/_headers. It only fails in production, because the vite dev
 * server serves no _headers. vite.config.ts publishes that loader and its .wasm
 * at /ort/ to match.
 */

import type { TTSEngine, Utterance, SynthResult, EngineCapabilities } from './types';
import { writeChannel } from '../util/audio';
import { normalizeForEspeak } from './normalize';

// q8 keeps the download small (~80 MB) while staying intelligible.
const MODEL_ID = 'onnx-community/Kokoro-82M-v1.0-ONNX';
const DTYPE = 'q8' as const;
const DEFAULT_VOICE = 'af_heart';
/** With nothing new for this long, the download has stopped: fall back to SAM. */
const MODEL_STALL_MS = 60_000;
/**
 * The same once the model is here. The 21 MB runtime then loads and starts up
 * without reporting anything.
 */
const MODEL_START_MS = 10 * 60_000;

// A small subset of the 28 voices kokoro-js ships (af_/am_/bf_/bm_).
const VOICES = ['af_heart', 'af_bella', 'am_michael', 'bf_emma', 'bm_george'] as const;

// Structural type for the RawAudio result, so transformers.js types stay out of
// this lazy module's signatures.
interface KokoroRawAudio {
  audio: Float32Array;
  sampling_rate: number;
}

// Structural type for the transformers.js ProgressInfo that gets formatted.
interface KokoroProgressInfo {
  status: string;
  file?: string;
  progress?: number;
}

export class KokoroEngine implements TTSEngine {
  readonly id = 'kokoro' as const;
  readonly label = 'KOKORO // NEURAL (NETWORK REQ.)';
  readonly caps: EngineCapabilities = {
    phonemes: false,
    params: [],
    variants: [...VOICES],
    heavy: true,
  };
  ready = false;

  private tts: { generate(text: string, opts: { voice: string }): Promise<KokoroRawAudio> } | null =
    null;
  private loadPromise: Promise<void> | null = null;

  constructor(
    private ctx: AudioContext,
    private onProgress?: (msg: string) => void,
  ) {}

  /** Downloads and initializes the model; throws on failure. Safe to call repeatedly. */
  load(): Promise<void> {
    if (this.ready) return Promise.resolve();
    if (this.loadPromise) return this.loadPromise;

    this.loadPromise = (async () => {
      this.onProgress?.('KOKORO: fetching neural model (this can take a while)...');

      // Dynamic import so kokoro-js and @huggingface/transformers are code-split
      // into a lazy chunk that only loads when this engine is selected.
      const { KokoroTTS, env } = await import('kokoro-js');

      // Must land before from_pretrained: onnxruntime-web reads wasmPaths when
      // it creates its first inference session. kokoro-js re-exports this as a
      // setter onto transformers' env.backends.onnx.wasm.wasmPaths, so it
      // overwrites the CDN default that the import above installed.
      env.wasmPaths = ortRuntimeUrl();

      // Give up on a download that has stopped, rather than leave the engine
      // pending forever (kokoro-js has no abort signal). Each piece that arrives
      // starts the wait again, so a slow connection gets as long as it needs.
      let timer: ReturnType<typeof setTimeout> | undefined;
      let settled = false;
      let patience = MODEL_STALL_MS;
      let giveUp: () => void = () => {};
      const stalled = new Promise<never>((_, reject) => {
        giveUp = () => reject(new Error('model download stopped'));
      });
      const waitAgain = (): void => {
        clearTimeout(timer);
        if (!settled) timer = setTimeout(giveUp, patience);
      };
      waitAgain();
      const fetchModel = KokoroTTS.from_pretrained(MODEL_ID, {
        dtype: DTYPE,
        progress_callback: (info: unknown) => {
          const news = info as KokoroProgressInfo;
          if (news.status === 'done' && news.file?.endsWith('.onnx')) patience = MODEL_START_MS;
          waitAgain();
          this.onProgress?.(formatProgress(news));
        },
      });
      const tts = await Promise.race([fetchModel, stalled]).finally(() => {
        settled = true;
        clearTimeout(timer);
      });

      this.tts = tts as unknown as {
        generate(text: string, opts: { voice: string }): Promise<KokoroRawAudio>;
      };
      this.ready = true;
      this.onProgress?.('KOKORO: model ready.');
    })();

    // On failure, clear the cached promise so a later attempt can retry.
    this.loadPromise.catch(() => {
      this.loadPromise = null;
    });

    return this.loadPromise;
  }

  async synthesize(u: Utterance): Promise<SynthResult> {
    if (!this.tts || !this.ready) {
      throw new Error('KokoroEngine.synthesize called before load()');
    }

    const voice = u.params.variant ?? DEFAULT_VOICE;
    // kokoro-js phonemizes through an eSpeak NG port, so it inherits eSpeak's
    // habit of spelling out all-caps initialisms. See ./normalize.
    const result = await this.tts.generate(normalizeForEspeak(u.text), { voice });

    const samples = result.audio;
    const sampleRate = result.sampling_rate;
    if (!samples || samples.length === 0 || !sampleRate) {
      throw new Error(`Kokoro produced no audio for: "${u.text}"`);
    }

    const buffer = this.ctx.createBuffer(1, samples.length, sampleRate);
    writeChannel(buffer, 0, samples);
    return { buffer };
  }
}

/**
 * Absolute URL of the directory holding the ONNX runtime files that
 * vite.config.ts publishes. The `ort/` below is coupled by name to
 * `ORT_URL_PREFIX` there, which spells the same directory for the build emit,
 * the dev middleware and the service worker's globIgnores. Nothing but this
 * comment links the two sides, and renaming one alone 404s the loader in every
 * environment.
 *
 * Two things matter: the trailing slash, because ort concatenates the filename
 * onto this prefix; and the URL being absolute, because ort resolves the
 * filename with `new URL(name, wasmPaths)` and silently falls back to a
 * module-relative path when that throws on a relative base. Both are asserted
 * in tests/ortRuntimeUrl.test.ts.
 */
export function ortRuntimeUrl(): string {
  return new URL(`${import.meta.env.BASE_URL || '/'}ort/`, document.baseURI).href;
}

/** Format a transformers.js progress event into a terse terminal line. */
function formatProgress(info: KokoroProgressInfo): string {
  if (info.status === 'progress' && typeof info.progress === 'number') {
    const file = info.file ? ` ${info.file}` : '';
    return `KOKORO: downloading${file} ${info.progress.toFixed(0)}%`;
  }
  if (info.status === 'done' && info.file) return `KOKORO: ${info.file} ready`;
  if (info.status === 'ready') return 'KOKORO: initializing...';
  return `KOKORO: ${info.status}`;
}
