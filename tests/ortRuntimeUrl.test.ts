import { describe, it, expect } from 'vitest';
import { ortRuntimeUrl } from '../src/tts/KokoroEngine';

// The prefix handed to onnxruntime-web as `env.wasmPaths`. Its two load-bearing
// properties are invisible at the call site and fail only in production: ort
// concatenates the filename onto the prefix (so a missing trailing slash eats
// the last path segment), and it resolves the result with `new URL(name,
// prefix)` while swallowing the throw a relative base produces, falling back to
// a module-relative path, i.e. straight back to the CDN the CSP blocks.
describe('ortRuntimeUrl', () => {
  it('ends in a trailing slash, because ort concatenates the filename onto it', () => {
    expect(ortRuntimeUrl().endsWith('/')).toBe(true);
  });

  it('is absolute — resolving it against an unrelated base leaves it unchanged', () => {
    const url = ortRuntimeUrl();
    expect(new URL(url, 'https://elsewhere.invalid/deep/path/').href).toBe(url);
  });

  it('resolves a runtime filename onto our own origin under /ort/', () => {
    const resolved = new URL('ort-wasm-simd-threaded.jsep.mjs', ortRuntimeUrl());
    expect(resolved.origin).toBe(new URL(document.baseURI).origin);
    expect(resolved.pathname.endsWith('/ort/ort-wasm-simd-threaded.jsep.mjs')).toBe(true);
  });
});
