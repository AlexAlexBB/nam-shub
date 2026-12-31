import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';
import { VitePWA } from 'vite-plugin-pwa';

// The two files onnxruntime-web loads at session-creation time. It builds both
// URLs by concatenating `env.wasm.wasmPaths` with these exact names, so serving
// them from /ort/ on our own origin is what keeps Kokoro inside the production
// CSP — see the header of src/tts/KokoroEngine.ts.
const ORT_RUNTIME_FILES = ['ort-wasm-simd-threaded.jsep.mjs', 'ort-wasm-simd-threaded.jsep.wasm'];

/**
 * Directory the runtime files are published under, relative to the site root.
 * Coupled by name to `ortRuntimeUrl()` in src/tts/KokoroEngine.ts, which spells
 * the same directory to build the prefix it hands onnxruntime-web. Rename one
 * side without the other and the loader 404s everywhere; the generateBundle
 * assertion below fails the build when the two halves diverge.
 */
const ORT_URL_PREFIX = 'ort/';

/**
 * Name of the rollup chunk holding the neural stack — assigned by manualChunks
 * below, matched by the globIgnore that keeps it out of the precache, and looked
 * for by the generateBundle assertion. Renaming it without the globIgnore would
 * silently precache 2.2MB.
 */
const KOKORO_CHUNK_NAME = 'kokoro';

/**
 * Resolve onnxruntime-web's dist directory by walking the same specifier chain
 * Vite does — app -> kokoro-js -> @huggingface/transformers -> onnxruntime-web,
 * each hop resolved from the previous package's own location. Resolving it from
 * the repo root instead agrees with Vite only while npm hoists a single copy of
 * each: nest a second onnxruntime-web under transformers and we would publish
 * the hoisted copy while Vite bundled the nested one, which builds green and
 * then fails to find its loader in production — the failure this plugin exists
 * to prevent.
 */
function resolveOrtDist(): string {
  let from: string = import.meta.url;
  for (const specifier of ['kokoro-js', '@huggingface/transformers', 'onnxruntime-web']) {
    try {
      from = createRequire(from).resolve(specifier);
    } catch (cause) {
      // This walk resolves with CJS export conditions, which none of these
      // packages promises to keep — Vite's browser walk can be intact while a
      // hop here loses its `require` entry, so say so instead of reading as
      // "not installed".
      throw new Error(
        `cannot resolve ${specifier} from ${from} to publish the ONNX runtime ` +
          '(if it is installed, a package may have dropped the require export ' +
          'condition this walk uses)',
        { cause },
      );
    }
  }
  return dirname(from);
}

/**
 * Publish onnxruntime-web's loader + binary at /ort/, in dev and in the build.
 * They are copied out of node_modules rather than vendored into public/ so the
 * 21MB binary stays out of git and can never drift from the installed
 * onnxruntime-web — a stale copy would fail only at runtime, in production.
 */
function ortRuntime(): Plugin {
  const distDir = resolveOrtDist();
  const sources = ORT_RUNTIME_FILES.map((name) => ({ name, path: join(distDir, name) }));

  return {
    name: 'nam-shub:ort-runtime',
    buildStart() {
      for (const { path } of sources) {
        // Loud on purpose: if an onnxruntime-web bump renames these, a silent
        // skip would put Kokoro back on the CDN the CSP blocks.
        if (!existsSync(path)) this.error(`onnxruntime-web runtime file not found: ${path}`);
      }
    },
    generateBundle(_options, bundle) {
      for (const { name, path } of sources) {
        this.emitFile({
          type: 'asset',
          fileName: `${ORT_URL_PREFIX}${name}`,
          source: readFileSync(path),
        });
      }

      // Publishing the right files only helps while the bundled onnxruntime-web
      // still asks for these exact names — it builds both URLs from string
      // literals, which survive minification into the chunk below. An upgrade
      // that renames either would otherwise ship a build that 404s its own
      // loader and falls back to the CDN the CSP blocks, so fail here instead.
      const kokoroCode = Object.values(bundle)
        .map((out) => (out.type === 'chunk' && out.name === KOKORO_CHUNK_NAME ? out.code : ''))
        .join('');
      if (!kokoroCode) {
        this.error(
          `no "${KOKORO_CHUNK_NAME}" chunk emitted — the neural stack is no longer isolated, ` +
            'so neither this check nor the precache globIgnore can find it',
        );
      }
      for (const { name } of sources) {
        if (!kokoroCode.includes(name)) {
          this.error(
            `bundled onnxruntime-web no longer references ${name} — update ORT_RUNTIME_FILES`,
          );
        }
      }

      // The other half of the prefix coupling: ortRuntimeUrl() in
      // src/tts/KokoroEngine.ts builds its prefix from the same directory name,
      // and its "./ort/" literal survives minification into some chunk. If no
      // chunk mentions the prefix, the two halves were renamed apart — the
      // loader would 404 in every environment, so fail the build instead.
      const chunkCode = Object.values(bundle)
        .map((out) => (out.type === 'chunk' ? out.code : ''))
        .join('');
      if (!chunkCode.includes(`/${ORT_URL_PREFIX}`)) {
        this.error(
          `no emitted chunk references "/${ORT_URL_PREFIX}" — ortRuntimeUrl() in ` +
            'src/tts/KokoroEngine.ts no longer matches ORT_URL_PREFIX',
        );
      }
    },
    configureServer(server) {
      // public/ would cover dev for free, but these are build artifacts; dev
      // still has to serve /ort/ because the app points there in every env.
      server.middlewares.use((req, res, next) => {
        const path = (req.url ?? '').split(/[?#]/, 1)[0];
        const match = sources.find((s) => path === `/${ORT_URL_PREFIX}${s.name}`);
        if (!match) return next();
        const type = match.name.endsWith('.wasm') ? 'application/wasm' : 'text/javascript';
        const body = readFileSync(match.path);
        res.setHeader('Content-Type', type);
        res.setHeader('Content-Length', body.length);
        res.end(body);
      });
    },
  };
}

/** Published name of the notices file. The link in index.html spells the same name. */
const NOTICES_URL = 'THIRD-PARTY-NOTICES.txt';

/**
 * Publish THIRD-PARTY-NOTICES.md at the site root as plain text, in dev and in
 * the build. The deployed bundle carries GPLv3 code (meSpeak / eSpeak NG), so
 * the notices and the pointers to that code's source have to travel with it;
 * emitting from the one file in the repo root means the served copy cannot
 * drift from the one a reader of the repo sees.
 */
function notices(): Plugin {
  const source = fileURLToPath(new URL('./THIRD-PARTY-NOTICES.md', import.meta.url));
  return {
    name: 'nam-shub:notices',
    buildStart() {
      if (!existsSync(source)) this.error(`notices file not found: ${source}`);
    },
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: NOTICES_URL, source: readFileSync(source) });
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if ((req.url ?? '').split(/[?#]/, 1)[0] !== `/${NOTICES_URL}`) return next();
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.end(readFileSync(source));
      });
    },
  };
}

/**
 * Fail the build if the finished dist/sw.js precaches the neural stack (the
 * kokoro chunk, anything under /ort/, anything onnx, any wasm) or lists a URL
 * twice. globIgnores below are what keep the first out; a redundant
 * includeAssets or includeManifestIcons is what causes the second. The small
 * KokoroEngine-*.js adapter is app-shell code and is allowed.
 */
function precacheGuard(): Plugin {
  let swPath = '';
  return {
    name: 'nam-shub:precache-guard',
    apply: 'build',
    configResolved(config) {
      swPath = resolve(config.root, config.build.outDir, 'sw.js');
    },
    closeBundle: {
      // 'post' runs this after VitePWA's own closeBundle, which writes sw.js.
      order: 'post',
      sequential: true,
      handler(error) {
        if (error) return;
        const sw = existsSync(swPath) ? readFileSync(swPath, 'utf8') : '';
        // Workbox writes the manifest as {url:"…",revision:…} literals; none
        // found means that format changed and this check has gone blind.
        const urls = Array.from(sw.matchAll(/\{url:"([^"]+)",revision:/g), (m) => m[1]);
        if (urls.length === 0) this.error(`no precache entries found in ${swPath}`);

        const banned = urls.filter(
          (url) =>
            `/${url}`.includes(`/${KOKORO_CHUNK_NAME}-`) ||
            `/${url}`.includes(`/${ORT_URL_PREFIX}`) ||
            /onnx|ort-wasm|\.wasm$/i.test(url),
        );
        const repeated = urls.filter((url, i) => urls.indexOf(url) !== i);
        if (banned.length > 0 || repeated.length > 0) {
          this.error(
            `bad precache. Neural files: [${banned.join(', ')}]. Listed twice: [${repeated.join(', ')}]`,
          );
        }
      },
    },
  };
}

// Relative base so the build works on Cloudflare Pages and from any subpath.
export default defineConfig({
  base: './',
  build: {
    target: 'es2022',
    sourcemap: false,
    chunkSizeWarningLimit: 3000,
    rollupOptions: {
      output: {
        // Consolidate the optional neural stack into one clearly-named lazy
        // chunk so the service worker can exclude it from the offline precache
        // (Kokoro downloads at runtime and is network-dependent by design).
        manualChunks(id) {
          if (
            id.includes('kokoro-js') ||
            id.includes('@huggingface/transformers') ||
            id.includes('onnxruntime') ||
            id.includes('phonemizer')
          ) {
            return KOKORO_CHUNK_NAME;
          }
          return undefined;
        },
      },
    },
  },
  worker: {
    // A plain script, so that it also runs where workers cannot be modules.
    format: 'iife',
  },
  test: {
    environment: 'jsdom',
    include: ['tests/**/*.test.ts'],
    // Importing the whole app under jsdom can take several seconds when every
    // suite's worker starts at once.
    testTimeout: 20_000,
    // Reset with the rest of the app when a test reloads the page. One copy kept
    // across pages has been seen to corrupt its memory and loop forever.
    server: { deps: { inline: ['mespeak'] } },
  },
  plugins: [
    ortRuntime(),
    notices(),
    VitePWA({
      registerType: 'autoUpdate',
      // No includeAssets, and no includeManifestIcons (on by default): the
      // icons and the bitcrusher worklet in public/ already match globPatterns
      // below, and either option adds each matching file to the precache a
      // second time. precacheGuard() fails the build on such a repeat.
      includeManifestIcons: false,
      workbox: {
        // Precache the app shell + SAM + mespeak + worklet (offline guarantee
        // covers SAM + mespeak). The neural Kokoro stack and any wasm are
        // excluded from the precache and handled by runtimeCaching instead.
        // `txt` is the notices file: precached so its link still opens offline,
        // and so the precache route answers it before navigateFallback can
        // hand a reader the app shell instead.
        globPatterns: ['**/*.{js,css,html,woff2,png,svg,json,txt}'],
        globIgnores: [`**/${KOKORO_CHUNK_NAME}-*.js`, '**/*.wasm', `${ORT_URL_PREFIX}**`],
        maximumFileSizeToCacheInBytes: 3 * 1024 * 1024,
        navigateFallback: 'index.html',
        runtimeCaching: [
          {
            // Best-effort cache for the optional Kokoro neural model (cross-origin, large).
            urlPattern: /^https:\/\/(huggingface\.co|cdn-lfs.*\.huggingface\.co|.*\.hf\.co)\/.*/,
            handler: 'CacheFirst',
            options: {
              cacheName: 'kokoro-model',
              expiration: { maxEntries: 32, maxAgeSeconds: 60 * 60 * 24 * 30 },
              cacheableResponse: { statuses: [0, 200] },
            },
          },
        ],
      },
      manifest: {
        // A stable identity for the installed app, so a later change to
        // start_url does not make browsers treat it as a different app.
        id: './',
        name: 'NAM-SHUB',
        short_name: 'NAM-SHUB',
        description: 'Tempo-locked incantation soundboard',
        categories: ['music', 'entertainment'],
        theme_color: '#0a0a0a',
        background_color: '#0a0a0a',
        display: 'standalone',
        orientation: 'any',
        start_url: './',
        scope: './',
        icons: [
          { src: 'icons/icon-192.png', sizes: '192x192', type: 'image/png' },
          { src: 'icons/icon-512.png', sizes: '512x512', type: 'image/png' },
          {
            src: 'icons/icon-maskable-512.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'maskable',
          },
        ],
      },
    }),
    precacheGuard(),
  ],
});
