/**
 * Engine registry with lazy loading and fallback to SAM. SAM is the only
 * guaranteed offline, dependency-free engine, so any failure to load an
 * auxiliary engine reverts to it and emits a diagnostic.
 */

import type { EngineId, TTSEngine } from './types';
import { SamEngine } from './SamEngine';

export type DiagnosticFn = (message: string, level?: 'info' | 'warn' | 'error') => void;

type Factory = (ctx: AudioContext) => TTSEngine | Promise<TTSEngine>;

export class EngineRegistry {
  private factories = new Map<EngineId, Factory>();
  private instances = new Map<EngineId, TTSEngine>();
  /** In-flight loads, so concurrent callers don't construct or download twice. */
  private loading = new Map<EngineId, Promise<TTSEngine>>();
  /**
   * Engines whose load already failed this session. Kokoro is an ~80MB download
   * behind a 60s timeout: without this, every pad that asks for it retries the
   * whole thing, so a board with four kokoro pads on a bad connection spends
   * four minutes downloading nothing before each one gives up in turn.
   */
  private failed = new Set<EngineId>();
  private sam: SamEngine;

  constructor(
    private ctx: AudioContext,
    private diag: DiagnosticFn = () => {},
  ) {
    this.sam = new SamEngine(ctx);
    this.instances.set('sam', this.sam);
  }

  register(id: EngineId, factory: Factory): void {
    this.factories.set(id, factory);
  }

  list(): EngineId[] {
    return ['sam', ...[...this.factories.keys()].filter((k) => k !== 'sam')];
  }

  /** Get a loaded engine, falling back to SAM on any failure. */
  async get(id: EngineId): Promise<TTSEngine> {
    if (id === 'sam') {
      await this.sam.load();
      return this.sam;
    }
    const existing = this.instances.get(id);
    if (existing?.ready) return existing;

    // Already tried and failed this session: go straight to the baseline
    // rather than paying for the same download and wait again.
    if (this.failed.has(id)) return this.get('sam');

    // Coalesce concurrent loads of the same engine, so a heavy Kokoro download
    // is not started twice by, say, the boot preload and an /engine switch.
    const inFlight = this.loading.get(id);
    if (inFlight) return inFlight;

    const factory = this.factories.get(id);
    if (!factory) {
      this.diag(`UNKNOWN VOICE MODULE "${id}" — REVERTING TO BASELINE`, 'warn');
      return this.get('sam');
    }

    const load = (async () => {
      const engine = existing ?? (await factory(this.ctx));
      this.instances.set(id, engine);
      await engine.load();
      this.diag(`VOICE MODULE ${engine.label} ONLINE`, 'info');
      return engine;
    })();
    this.loading.set(id, load);

    try {
      return await load;
    } catch (err) {
      this.instances.delete(id); // never cache a half-loaded engine
      this.failed.add(id);
      this.diag(
        `AUX VOICE MODULE "${id}" OFFLINE (${(err as Error).message}) — REVERTING TO BASELINE`,
        'error',
      );
      return this.get('sam');
    } finally {
      this.loading.delete(id);
    }
  }
}
