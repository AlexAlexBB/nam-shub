# Third-Party Notices

NAM-SHUB bundles / loads the following third-party components. This is a
personal project, published free of charge at https://nam-shub.2bz.ca. Its own
code is licensed GPL-3.0 (see [LICENSE](LICENSE)); the components below keep
their own licenses. Notices are provided in good faith. No third-party
source is modified: each component below ships exactly as its published npm
package (sam-js 0.2.1, mespeak 2.0.2, kokoro-js 1.2.1), so the upstream
projects linked here are the corresponding source for the copies this site
serves.

## Speech engines

- **sam-js** — a JavaScript port of SAM (Software Automatic Mouth), originally
  released for the Commodore 64 in 1982. The original SAM has **no clear
  open-source license** (the port is offered "use at your own risk"). Included
  here for personal/creative use only; revisit before any commercial use.
  https://github.com/discordier/sam

- **meSpeak.js / eSpeak NG** — **GPL v3.0**. meSpeak is the default voice and is
  bundled, unmodified, in the deployed build. Per the GPL, the corresponding
  source is available from the upstream projects:
  - meSpeak.js: https://www.masswerk.at/mespeak/
  - eSpeak NG: https://github.com/espeak-ng/espeak-ng
  Full GPLv3 text: https://www.gnu.org/licenses/gpl-3.0.html

- **kokoro-js** — **Apache License 2.0**. Loaded lazily; the neural model is
  downloaded from the Hugging Face CDN on first use, not bundled.
  https://github.com/hexgrad/kokoro
  - Model: `onnx-community/Kokoro-82M-v1.0-ONNX` (Apache-2.0).
  - Depends on `@huggingface/transformers` (Apache-2.0) and `phonemizer`.
  - **phonemizer** declares Apache-2.0 but its distributed build ships
    **eSpeak NG compiled to WASM** (verified in `node_modules/phonemizer/dist/`:
    `eSpeakNGWorker` exports) — eSpeak NG is **GPL v3.0**. So the Kokoro path
    carries eSpeak NG too: dropping meSpeak alone would NOT make this project
    permissively licensable.

## Build / runtime

- **Vite**, **vite-plugin-pwa** (Workbox) — MIT.
- **TypeScript**, **Vitest** — Apache-2.0 / MIT (dev only).

## Fonts

None bundled. The UI uses the system monospace font stack (JetBrains Mono / IBM
Plex Mono if installed, otherwise the platform default) — nothing
non-redistributable ships.

## Provenance

The speech, glitch, and effects engines and the amber CRT design system are
derived from the VOIGHT-KAMPFF Voice Synthesis Unit project — a sibling personal
project by the same author. The same third-party licensing constraints carry
across: GPLv3 for the bundled meSpeak/eSpeak NG engine, and personal use only
for SAM.
