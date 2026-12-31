/**
 * meSpeak in a worker of its own. MespeakEngine starts these and throws them
 * away; see there for why.
 *
 * Imports are static so that the build puts the synth, its config and the
 * English voice in one file, which the page can keep a copy of. Anything that
 * goes wrong while this file loads reaches the page as the worker's `error`.
 */

// @ts-expect-error - mespeak ships no type declarations
import * as meSpeakModule from 'mespeak';
import config from 'mespeak/src/mespeak_config.json';
import voice from 'mespeak/voices/en/en.json';

export interface MeSpeakOptions {
  /** Any truthy value that is not a format name returns a plain ArrayBuffer. */
  rawdata: true;
  variant: string;
  pitch: number;
  speed: number;
  amplitude: number;
}
export type Ask = { text: string; opts: MeSpeakOptions };
export type Answer = { ready: true } | { wav: ArrayBuffer | null } | { error: string };

interface MeSpeak {
  loadConfig(config: object): void;
  loadVoice(voice: object): void;
  speak(text: string, opts: MeSpeakOptions): ArrayBuffer | null;
  isConfigLoaded(): boolean;
  isVoiceLoaded(voice: string): boolean;
}

const scope = self as unknown as {
  onmessage: ((event: { data: Ask }) => void) | null;
  postMessage(answer: Answer, transfer?: Transferable[]): void;
};

const record = meSpeakModule as { default?: MeSpeak } & MeSpeak;
const meSpeak = record.default ?? record;
meSpeak.loadConfig(config);
meSpeak.loadVoice(voice);
// Asked rather than taken from loadVoice's callback, which in 2.0.2 reports
// failure for every voice passed as an object.
if (!meSpeak.isConfigLoaded()) throw new Error('meSpeak: config not loaded');
if (!meSpeak.isVoiceLoaded(voice.voice_id)) throw new Error('meSpeak: en voice failed to load');

scope.onmessage = ({ data }) => {
  try {
    const wav = meSpeak.speak(data.text, data.opts);
    scope.postMessage({ wav }, wav ? [wav] : []);
  } catch (err) {
    scope.postMessage({ error: String((err as Error)?.message ?? err) });
  }
};
scope.postMessage({ ready: true });
