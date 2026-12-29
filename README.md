# NAM-SHUB

**Live: https://nam-shub.2bz.ca**

NAM-SHUB is a tempo-locked soundboard for synthetic speech. Type words into a
pad, hit it, and a robot voice says them. Pads latch into loops on a musical
interval, so one phrase can repeat every two beats while another mutters every
half beat under it, all on one clock. A step sequencer plays pads as lanes and
a shared effects rack processes the mix.

Nothing here tries to sound human. The default voice is a formant synth, the
fallback is a 1982 Commodore speech program, and a per-pad glitch stage can
stutter, drop and shuffle phonemes until the words come apart. It runs entirely
in the browser, with no server and no account. Boards live in localStorage,
travel as a URL, or export as JSON.

The name is from Neal Stephenson's *Snow Crash*, where a nam-shub is speech
that executes on whoever hears it.

## Features

- **64 pads** in four banks of 4×4. Each pad has its own text, voice preset,
  pitch, rate, glitch settings, loop and level. Up to four voices of the same
  pad overlap before the oldest is cut.
- **Three speech engines, all in the browser:**
  - **eSpeak / Klatt** (`mespeak`), the default. Formant synthesis, bundled,
    works offline.
  - **SAM** (`sam-js`), the 1982 Software Automatic Mouth. Small and always
    available; every other engine falls back to it.
  - **Kokoro** (`kokoro-js`), an 82M-parameter neural voice. Its model (about
    80 MB) downloads from Hugging Face on first use, so it needs a network
    connection and is not part of the offline guarantee.
- **About 25 voice presets**, from CLEAN and STANDARD UNIT through PHONEME SOUP,
  NUMBERS STATION and MELTDOWN.
- **Per-pad loops** every 0.5 to 128 beats, or free-running on a timer in
  seconds. Beat-locked loops take an offset in half-beat steps, so two pads on
  a 32-bar loop can answer each other. Loop starts quantize to the beat, the
  bar, or not at all, and a retrigger over a pass that is still sounding can
  `cut` it, `overlap` it or `skip`.
- **Word rhythm.** A pad can speak one word at a time on the transport grid. An
  interval sets the spacing and a pattern sets the figure:

  | Pattern | Feel |
  | --- | --- |
  | STRAIGHT | One word per interval. |
  | OFFBEAT | Words on the "and"s, never on the count. |
  | TRESILLO | 3+3+2. |
  | CINQUILLO | The tresillo with its gaps filled: 2+1+2+1+2. |
  | GALLOP | Long-short-short. |
  | SWUNG | Every slot, in 2:1 long-short pairs. |
  | CLAVE 3-2 | Son clave; the figure takes two cycles to close. |

  Onsets are measured in intervals, so the same pattern is a different groove
  at each spacing. Timing is exact and deterministic. Texts truncate at 32
  words, and each word is rendered separately, so an edit re-renders only the
  words that changed.
- **Transport** from 30 to 300 BPM with tap tempo. Tempo changes keep the beat
  phase, so running loops stay in step.
- **Sequencer** with one pattern of 4 to 256 steps, step lengths from a
  sixteenth note to a bar, and pads as lanes. Long patterns scroll under a bar
  ruler and the playhead follows.
- **Effects rack** on the master bus: drive, bitcrush, ring modulator, formant
  filter, filter, delay, reverb. Bitcrush runs in an AudioWorklet with a
  WaveShaper fallback. A glitch drive can flip random effect parameters on a
  bar-locked or free-running clock.
- **Populate** fills the current bank from one of eight phrase generators
  (ship announcements, radio procedure, alien gibberish, numbers station and
  others), each with its own voice palette. RANDOMIZE refills all four banks
  at once, each in a different style, and a first visit opens on a board
  filled the same way. When the sequencer has no steps on, both also write a
  short starter groove over four pads of the bank on screen.
- **Boards** autosave. Named boards save, load and delete, NEW BOARD starts a
  blank one, a whole board fits in a compressed `#rb1:` URL, and JSON imports
  and exports. Opening someone's link, or changing the board in a second tab,
  first puts the board that was there on the named list.
- **Installable PWA.** The app shell, SAM and meSpeak are precached, so it
  opens and plays offline after one visit. INSTALL at the top of the •••
  menu adds it to a desktop or home screen where the browser allows it; on an
  iPhone or iPad the menu gives the Share-sheet steps instead.
- **Accessibility.** Pads are real buttons with descriptive labels and roving
  focus, announcements go through one polite live region, and REDUCE MOTION and
  REDUCE FLASHING are honored by the beat lamp, the pad flashes and the CRT
  overlay.

## Keyboard

| Key | Action |
| --- | --- |
| `1` `2` `3` `4` / `Q` `W` `E` `R` / `A` `S` `D` `F` / `Z` `X` `C` `V` | Play pads 1–16 of the current bank |
| `Shift` + pad key | Arm or disarm that pad's loop (arming launches it) |
| `[` / `]` | Previous / next bank |
| `Space` | Play / stop the transport |
| `T` | Tap tempo |
| `Alt` + `E` | SILENT EDIT latch (clicks select a pad without playing it) |
| `Alt` + `S` | Sequencer drawer |
| `←` `→` `↑` `↓` | Move the selection |
| `PgUp` / `PgDn` | In the sequencer matrix, jump back or forward one bar |
| `Enter` | Play the selected pad |
| `Esc` | Leave the text field, or dismiss one panel; otherwise STOP ALL |

Pad keys are positional: `Q` is always the fifth pad of whichever bank is
showing. `Esc` is the panic key and gives that up only to dismiss something,
one panel per press. The sequencer drawer is open from the start (collapsed on
a phone), so it takes `Esc` only while focus is inside it.

With the mouse, click a pad to play and select it; right-click or long-press
selects it silently. A pad that is still speaking stops on the next click, and
a looping pad stops at its next quantize point.

## Architecture

Plain TypeScript and the Web Audio API, built with Vite. There is no UI
framework: each component in `src/ui/` builds its own DOM and repaints from the
store.

```
src/
  main.ts       entry point: waits for the ENERGIZE GRID click
  bootGate.ts   buffers an early ENERGIZE GRID press until boot can run
  app/          boot wiring, board actions, trigger funnel, frame loop
  state.ts      board and session types, defaults, the store
  board/        codec (sparse JSON + compressed share links), storage, populate
  transport/    clock worker, lookahead scheduler, loop / word / step sources
  tts/          one adapter per speech engine behind a common interface
  glitch/       phoneme-level corruption applied before synthesis
  playback/     render queue, content-addressed render cache, voice manager
  audio/        AudioContext, the effects rack, granular stage, glitch drive
  ui/           grid, pad inspector, transport bar, sequencer drawer, FX panel
  util/         small helpers: audio buffers, DOM, math, seeded RNG, WAV
tests/          Vitest suites (jsdom), grouped by feature
```

### Design notes

- **Speech is rendered ahead of time.** Synthesis is too slow and too uneven to
  run on a beat, so every pad is rendered to an `AudioBuffer` when it is
  edited. A trigger only ever plays a cached buffer. The cache key covers
  everything that can change the waveform (engine, text, voice parameters,
  glitch settings, seed), and a render that fell back to another engine is
  never stored under the requested engine's key.
- **One scheduler decides when anything sounds.** A lookahead scheduler asks
  each event source (loops, word rhythm, the sequencer pattern) for the events
  in a short window ahead of the audio clock and schedules them on
  `AudioContext.currentTime`. Its tick runs in a Worker, because browsers
  throttle timers in background tabs; after a stall the window is clamped
  forward so the backlog is dropped, not played.
- **The board format is sparse and tolerant.** Serialization emits only what
  differs from the defaults, which keeps a 64-pad board small enough for a URL.
  `normalizeBoard` never throws and merges whatever it can validate over the
  defaults, so old boards, hand-edited JSON and bad share links all load.
- **Strict CSP.** `public/_headers` allows no inline script. The ONNX runtime
  that Kokoro needs is served from the app's own origin by a small Vite plugin,
  and the build fails if the file names it publishes stop matching what the
  bundle asks for.

## Develop

Requires Node 20.19+ or 22.12+.

```bash
npm install
npm run dev                 # Vite dev server
npm run check               # everything that has to pass, about two minutes
npm test                    # Vitest, single run
npm run test:watch          # Vitest, watch mode
npm run lint                # ESLint
npm run format              # Prettier, rewrite files
npm run format:check        # Prettier, check only
npm run build               # type-check, then build dist/ with the service worker
npm run preview             # serve the built dist/
node scripts/gen-icons.mjs  # regenerate the PWA icons
```

TypeScript is pinned to 5.5.4 on purpose; newer typed-array generics break the
speech engine code.

`dist/` is a static site and can be hosted anywhere. `base` is relative, so it
works from any path. `public/_headers` is in Cloudflare Pages format; on another
host, carry its Content-Security-Policy over or Kokoro and the bitcrusher
worklet will not load.

## Credits

The speech, glitch and effects engines and the amber CRT look come from an
earlier project of mine, the [VOIGHT-KAMPFF voice synth](https://vk.2bz.ca).
The grid, transport, scheduler, sequencer and persistence are new here.

The speech engines are third-party work: SAM, meSpeak / eSpeak NG (GPLv3) and
Kokoro (Apache-2.0). See [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md) for
their licenses and where to get their source.

## License

NAM-SHUB's own code is licensed under the GNU General Public License, version 3
only. See [LICENSE](LICENSE). You may use, change, share and sell it, as long as
any copy you hand out stays under the same license with its source. The
third-party engines keep their own licenses. SAM has no clear license, so check
it before shipping a copy commercially.
