# Game engine mode: design and ownership (row 2847)

Status: design contract for the game-engine-mode rows 2844 to 2860. It states what the mode is, who owns each piece of
state and each process, what it may never do, and the order the rows land in. It changes no existing owner. It builds on
`specs/game-engine-playtest-loop.md` (project identity, edits, bounded playtest, defects and repairs, evidence kinds),
`specs/process-lifecycle.md`, `specs/standalone-desktop.md` and the approval model.

## Goal

A user explicitly selects one game project (or asks Orvlet to start one) on this Mac. Orvlet's agent designs a **bespoke
engine for that game** (row 2844: Swift, C++ or Rust, chosen per game, not a general-purpose engine), builds it, runs it, and
lets the user play it inside Orvlet (row 2845) or in a web page (row 2848). It measures performance on this Mac's Apple
Silicon (row 2846), lets the user choose the target platform (row 2849) and, for the console targets of rows 2850 to 2860,
builds for or emulates that platform with tools the user already has. Nothing is installed, downloaded, published or
purchased without the user's approval; everything runs on this Mac.

## Vocabulary

- **Game project**: one directory the user selected. Identity is `workspaceIdentity?.trim() || workspacePath`; a path alone is
  not a remote identity (AGENTS.md).
- **Engine design**: a versioned document in the project (`.orvlet/game/engine-design.md`) that names the language, the target
  platforms, the frame budget, the memory budget and the module boundaries, and says why the engine is shaped this way for
  this game (the alternatives considered and the reason this shape fits). Every generated engine ships with this document.
  The agent writes it; the user approves it before any engine source is created from it.
- **Target**: one of `macos-native`, `web`, or a console target. A target has a **toolchain record** (what builds it, what runs
  it) and a **fidelity** (`native`, `emulated`, `build-only`). The record names only tools found on this Mac or listed in a
  user-approved install plan.
- **Run**: one build or play session of a target, with a run ID, a budget and a process group.

## Ownership

| Concern | Owner | Notes |
| --- | --- | --- |
| Project record, engine design, target selection, run records, defects, repairs, review state | **Local Host** (per window) | Per-window, like the other workspaces. Persisted under the project's `.orvlet/game/` and the Host's own store. |
| Tool admission (build, run, file writes, installs) | **Local Host** tool-admission owner | Every build and install is an approved tool call; the approval prompt shows the command, directory and target. |
| Windows that show a running native game, and the processes behind them | **Main** | Main owns native windows and processes, not task or session state. A headless build or run is a bounded child process group of the Host's game service. |
| Web target preview | **Main** | A loopback static server bound to 127.0.0.1 with a per-run token, serving only the project's `dist` folder; no outside connections, no cross-origin access. Closed with the run. |
| Agent communication | stdio | Between the Host, adapters and build processes. No sockets for control. |
| Renderer | UI hooks, `IPlatformService` | Renders state; holds no run state; never spawns processes. |

Owner/lease routing, stale-run defenses and the CommandInbox admission order stay as they are: a run belongs to the window
that started it, a second admission for the same project is refused while one is active, and a handle from an earlier run is
refused, not reused.

## Processes

1. **Build**: the toolchain command for the target (SwiftPM or Xcode for Swift, CMake or Make for C++, Cargo for Rust,
   an emscripten or wasm toolchain for web) runs as a child process group of the Host's game service with a wall-clock budget,
   an output cap and the project directory as the only writable root (plus its own build folder). Compile success is never
   reported as "the game works".
2. **Run**: the built game starts as its own process group; a windowed game is hosted by Main in a native window, a headless run
   (tests, playtest, performance) has no window. A run is stopped by its owner only; stopping kills the whole group.
3. **Playtest and performance**: the bounded loop of `game-engine-playtest-loop.md`. Frame-time claims need `performance`
   evidence with raw samples and the hardware identity (chip family, GPU cores, memory), never a single average.
4. **Emulated console targets** (rows 2850 to 2860): a user-installed emulator or reference runtime is launched as a run of
   fidelity `emulated`. Orvlet ships no console firmware, BIOS, boot ROM, commercial ROM or key; the user supplies any
   such file, Orvlet reads it only from the path the user chose and never copies it into a project or a receipt.
   Scripted input must use the input path the emulator actually drives: for the SNES proof game (row 2851) the ROM
   reads the hardware auto-joypad registers `$4218`/`$4219` after waiting for `HVBJOY` to clear, because an emulator's
   scripted controller state is sampled by that reader; a manual `$4016` strobe running alongside it can read zero.
5. **Export** (`macos-native`): an approved build that assembles the game and its assets into a self-contained `.app` in the
   project's export folder, which runs without Orvlet. It is signed ad-hoc or with an identity the user supplies, never with
   an Orvlet distribution identity, and the exported app is the user's artifact like every other project file. Export is
   proven by launching the exported app itself, not by the in-Orvlet run.

## Data and state rules

- The engine source, the game's assets and the engine design are the user's own files in the project directory. Orvlet
  keeps no copy outside it, claims no rights in them, and they stay usable with ordinary tools if Orvlet is removed.
- All persisted records are runtime-validated (zod) and versioned; unknown versions are refused, never guessed.
- The engine design and the toolchain record carry hashes of what they were derived from; an edit made outside Orvlet
  (hash mismatch) is a stale refusal, not an overwrite, and the user's own changes are preserved.
- Logs go through the service logger and never contain credentials, firmware paths outside the project, or private data.
- No telemetry, no crash upload, no hidden network retries. A toolchain that needs a download is listed in an install plan the
  user approves item by item (name, source, size) before anything is fetched.

## Row map and order

1. **2847** this document: design and ownership.
2. **2849** target choice (data model: `Target`, toolchain records, `fidelity`) and **2845** build, run, play and the
   standalone export (Host game service, Main window hosting, run records) for `macos-native`.
3. **2848** web target (loopback preview server, wasm toolchain record) and **2846** per-game Apple Silicon performance
   (headless performance runs with raw samples).
4. **2844** the bespoke engine per game (the agent's design-then-build loop on top of 2845 and 2849).
5. **2850 to 2860** console targets, easiest first (8-bit and Game Boy, then 16/32-bit handhelds and SNES, Atari, fantasy and
   indie handhelds, then the larger families), each as a toolchain record plus an emulated or build-only run, never as a
   claim that real console hardware was tested.

## Acceptance for each later row

A row counts only with a real run in the app on this Mac: the project is selected, the agent's tool calls are approved in the
prompt, the build output and the run are observable, the evidence kind named above is recorded, and a restart marks an
unfinished run `interrupted` without replaying its edits. Unit tests and compile success alone are not acceptance.

## Not decided here

- The exact language per game (the agent proposes, the user approves in the engine design).
- Console targets that need hardware, accounts or keys Orvlet cannot hold: they are `build-only` or out of scope, stated in the
  toolchain record, and never reported as played.

## Implemented base slice (2026-11-02)

Status: the base game-engine surface ships for the `web` and `console-style` targets. Rows **2845**,
**2848**, **2876**, **2879** and **2887** are proven by a real app run; **2849** and **2883** stay
Partial with the exact gaps below.

### What ships

- **Project record.** `create` writes `game/<name>/` inside the task's project with
  `.orvlet/game/project.json` (version 1, parsed), `.orvlet/game/engine-design.md` (language, target,
  frame and memory budgets, module boundaries and alternatives), `src/` engine sources,
  `assets/scene.json`, `mods/`, `dist/` and a README. The record carries the design hash, the target
  record, builds, save metadata, enabled mods and the last run.
- **Targets.** `macos-native`, `ios-simulator`, `appletv`, `android`, `web` and `console-style` each
  have a toolchain record (detected tools on this Mac), a fidelity, and a shape (graphics API, input,
  packaging, frame/memory budgets). The picker asks for the target at game start and records it.
- **Build.** The Host uses the local, offline toolchain built into Orvlet: Node's TypeScript type
  stripper plus a small module bundler. It emits `dist/game.js` (classic script, so a `file://`
  export works), `dist/core.mjs` (dependency-free portable core) and copies the page, mods and
  assets. No third-party engine and no download. Constraints run first; a violation refuses the
  build.
- **Play.** The Host opens a loopback static server on `127.0.0.1` with one random token per run,
  serving only the project's `dist`. The app embeds the page in its Chromium browser frame; the
  renderer's Content Security Policy allows exactly `http://127.0.0.1:*` as a frame origin and
  nothing remote. The game is cross-origin from the app page and has no preload, no Node integration
  and no parent access. The runtime is a fixed 60 Hz accumulator, WebGPU with a WebGL2 fallback,
  WebAudio and Gamepad input.
- **Edits.** While a run is active, the Host watches `src/`, `assets/`, `mods/` and `index.html`,
  rebuilds on a change, and bumps the run generation. The page polls `/api/version` and reloads the
  new build; a failed rebuild keeps the last working dist.
- **Logs.** Every run writes `.orvlet/game/runs/<runId>/run.log` and mirrors the latest record to
  `.orvlet/game/last-run.json`, which the agent reads with its ordinary file tools. A guest crash is
  reported to the Host with its stack, flips the run to `crashed`, and stays in the log after the
  app restarts (`interrupted` runs are never replayed).
- **Replays.** Every play run records input transitions, one digest per frame and the save bytes at
  the moment recording began, so a run resumed after a power-off also replays from its exact start
  state. `build` runs all recorded replays through `dist/core.mjs` and fails at the first frame whose
  state or frame output differs; `runReplays` reports the same result on demand.
- **Saves.** The save record is 32 bytes with a checksum. The Host pads it to the target's media:
  8 KiB battery-backed cartridge SRAM (Game Boy profile), a 128 KiB memory card (console-style), or
  a 64 KiB file save (web/native). Saves live under `.orvlet/game/saves/<media>/` and survive a
  power-off and reload of the running game.
- **Hardware constraints.** The checker reads `assets/scene.json` against the target's hardware
  profile (DMG: 10 sprites per scanline, 40 sprites, 4 colours per palette, 3 palettes, 8 KiB VRAM,
  32 KiB ROM with no mapper, or MBC1/MBC5) and names the exact frame, scanline and asset at fault
  before a build.
- **Display and mods.** Optional CRT display filter (scanlines, curvature, saturation) on modern
  targets. Mods are modules under `mods/` with a presentation-only API (`setPresentation`, `on`,
  `getState`, `toast`); `mods/example-boost.mod.js` loads and is visible. Because mods never touch
  the simulation, replays and saves stay deterministic with or without them.

### Local-model art generation (row 2874)

The game toolbar offers **Generate with model** alongside procedural **Generate art**. It uses
the existing workspace artifact-service command with `source: engine-image-model`, the Local
Host's selected local image-model port, and the existing serialized asset owner. It does not pick
a hosted provider or silently fall back to procedural pixels. Missing model selection is reported
by that owner. Generated sprites, tiles and backgrounds pass through the target palette, tile and
sprite-size conversion and actual-pixel constraint checks before the set is imported. Qualification
must retain real local inference and the imported asset/checker output; injected painters are
behavior tests only.

### Limits of this slice

- Every target builds the same bundle (`dist`); the native hosts wrap it: macOS and the iOS Simulator (WKWebView), Apple TV
  (the portable core in JavaScriptCore, drawn with CoreGraphics; tvOS has no WebKit) and Android (an APK built with the SDK
  tools around a WebView). Each host is proven by one run on a dedicated simulator or emulator (below). A target is claimed as played only
  with that run's receipt.
- There is no console emulator target. Cartridge and memory-card saves are proven across a power
  cycle in the game runtime, not inside an emulator, so the emulator clause of row 2883 is not met.
- Optional cloud sync for modern targets is not implemented (the row marks it optional).
- Replays cover the portable simulation and the frame digest. Presentation-only mods and the CRT
  filter are deliberately outside the digest.
- Rust/C++ to WebAssembly is not used: no `wasm32` target or `wasm-ld` is installed, and this lane
  may not download. The hand-written TypeScript route that the row allows is used instead.

### iOS Simulator host (row 2849)

`exportIos { projectId, deviceName? }` (`gameEngineIos.ts`) compiles a UIKit + WKWebView host with `xcrun --sdk iphonesimulator
swiftc -target arm64-apple-ios17.0-simulator`, copies the built `dist` into the bundle as `game/`, signs it ad-hoc, boots the named
simulator device (default `iPhone Duo`; a device that was already booted stays booted, otherwise it is shut down again),
installs and launches it with `--self-test`, reads the status the game writes into the app's own Documents folder
(`self-test.json`, with frames, renderer, platform and screen size) and takes a screenshot. `port` builds the `ios-simulator`
variant the same way and records the `.app` path. One simulator at a time, as everywhere else in the lanes.

### Extras slice (2026-11-02)

The web and console-style engines now also carry the extras of rows 2874, 2875, 2877, 2878, 2881,
2882, 2883, 2884, 2885 and 2886. The native macOS host of rows 2847 and 2849 is now real.

- **Generated art (2874).** `generateAssets` writes one RGBA atlas and `assets/assets.json`. The
  default route is a deterministic local pixel-art model (a seeded shape grammar): player frames,
  gem, goal, four tiles and two background tiles, quantised to the target palette. A second route
  calls the chosen Orvlet Engine image model and quantises its PNG to the same palette; it is wired
  through `GameEngineOptions.generateImage` but was not executed in this slice (no image model was
  started). The atlas is embedded in `dist/atlas.js`, so the game, the static export and the native
  app show the generated art; `assets/scene.json` remains the constraint manifest.
- **Sound (2875).** `src/apu.ts` is a register-level Game Boy APU (two pulse channels with duty,
  envelope and sweep, the wave channel with wave RAM, the noise channel with the 15/7-bit LFSR, the
  512 Hz frame sequencer, length counters and NR50/NR51/NR52 mixing) and `createMusicBox` writes the
  real NR10-NR52 registers from an original 32-step tracker, with jump, collect, clear and hurt
  effects. PCM is rendered from the registers and played through a ScriptProcessor; `renderSeconds`
  renders the same PCM without a device for the check. The DMG chip is the default; the other profiles' chips are
  drivers described in "Sound chips for the other console profiles" below.
- **Level editor (2877).** `editor/index.html` and `editor/editor.js` are generated per project. The
  Host serves only that folder on loopback with one token per session, and the editor reads and
  writes `assets/levels/level-1.json` through validated `/api/level` and `/api/assets`. The core
  imports the level file, so the next build and run use the saved tiles, spawn, gems and goal.
- **Playtest agent (2878).** The running game exposes a search agent that chooses among five input
  candidates by a ten-frame rollout on a cloned core state, plays through the same input path as the
  player, records the canvas with MediaRecorder, reports a softlock after 600 frames without
  progress, reports a crash from the runtime error path, reports every gem still uncollected when
  the level clears, records gem timing and frames to clear, and posts the report with the WebM video.
- **Accessibility (2884).** Key and gamepad-button remapping, a colour-blind display palette,
  adjustable speed (0.25x-4x) and captions for jump, collect, clear and hurt are persisted in the
  project record and applied while playing.
- **Standalone macOS app (2847, 2849).** `exportNative` compiles a tiny Swift + WKWebView host with
  the local toolchain, copies `dist` into the bundle, signs it ad-hoc, verifies the signature, and
  launches the exported executable with `--self-test`; the app writes the live game status back, so
  "the app runs" is the app's own report. The native Mac target builds this bundle and plays it.
- **Performance (2846, shared runtime only).** The shared runtime measures raw frame durations and
  heap use; the Host adds P50/P95/P99, the chip and memory identity, writes the raw report and a
  frame-time SVG. That WebGPU measurement is not the row's proof: the Metal-direct measurement,
  graph, memory record and tuning loop for a generated native engine are specified under "Game
  tools for the agent" below and executed in lane w3-diff2 (2026-11-10).
- **Ports (2881).** `port` copies the same core, level, atlas, APU and editor into sibling projects
  for the chosen targets, rewrites the target record and design, builds each, exports the native
  variant, and records a keeps/adapts matrix. The web and console-style variants still share the
  TypeScript engine; the row's "its own native engine" clause is met only by the macOS host.
- **Netplay (2882).** The core supports two bodies. `netplay` runs two copies of the built core over
  a simulated reliable link (one-way latency, jitter and packet loss), predicts the peer input,
  rolls back on mismatch and resimulates; the report compares the rollback digest with an in-order
  reference. Local co-op runs both bodies in the app. There is no two-client online session surface.
- **Saves (2883).** Per-target media (8 KiB cartridge SRAM, 128 KiB memory card, 64 KiB file) and
  the power-cycle restore are proven in the app. No emulator exists, so the emulator clause is not
  met; cloud sync remains optional and unbuilt.
- **Physical release kit (2885).** `buildRelease` produces a real UDZO disc image with the signed
  app (`hdiutil verify` passes), a 4.7 in label SVG, a 5.4 x 7.5 in keep-case box-art SVG with a
  real gameplay screenshot, and a three-page PDF manual at the same page size.
- **Store packaging (2886).** `buildStore` produces a signed app copy with App Store metadata, a
  Steam store page with screenshots and the playtest trailer, an itch.io static build and page copy,
  and a homebrew dmg drop. Signing for store distribution, notarization and publishing are the
  owner's actions and are not claimed.

### Executed

See `docs/parity-workstreams/receipts/w121-20261102/` for the real app log, screenshots and
verdicts. The app run drove every extras surface above on a disposable profile: 18/18 checks, no
page errors. It measured 180 frames at p50 8.3 ms / p95 9.1 ms / p99 9.2 ms on this M5 Max, ran a
151-frame playtest that found an unreachable gem and attached a 75,906-byte WebM, played a
900-frame rollback check at 4 frames of latency and 5% loss (135 rollbacks, 676 resimulated frames,
digests match), exported and ran a 209 KiB signed app, built three port variants, and produced the
disc image, printed manual, store kits and trailer.

### Not run

- A real local image-model asset run (the path exists; no image model was started).
- Console emulator runs (2875/2883 emulator clauses), and the non-DMG sound chips.
- A two-client online session; netplay is a loopback simulation plus local co-op.
- Store signing/notarization and publishing; cloud saves.

## Console emulator targets (2026-11-05)

Fidelity `emulated`, proven headless. `tools/game-console/mgba-harness.c` links the user's libmgba (MPL-2.0, dynamic,
not bundled), runs a ROM for N frames, writes a PPM screenshot and prints one JSON line. `gameEngineConsole.ts` builds
original sample ROMs (`tools/game-console/samples/`): Game Boy with RGBDS, GBA with `arm-none-eabi-gcc` (no BIOS: the
emulator's built-in replacement is used; the image is padded past 256 KiB so it is not taken for a multiboot upload).

**Emulator debugger access (row 2880).** The harness answers `--break ADDR` (single-steps until the program counter
reaches ADDR; ARM reports PC 8 bytes ahead, handled), `--read ADDR:LEN` (any bus address: VRAM, OAM, palette RAM, I/O,
work RAM) and reports cycles run and registers. The interactive session form, the agent tools and the decoded views
are specified in "Emulator debugger tools" below.

Targets without a toolchain AND an emulator on this Mac stay unbuilt: they are recorded Partial with the exact missing
tool. No BIOS, firmware or commercial ROM is downloaded or shipped.

### Original console targets (2026-11-08)

`tools/game-console/prove-n3.sh <outdir>` rebuilds and boots original from-scratch programs (no third-party engine, no
BIOS or commercial ROM) headlessly: Atari 2600 (dasm), SG-1000 (WLA-DX Z80), Mega Drive (m68k-elf-gcc), a Z80 arcade board
(own ROM set for MAME's `pacman` board driver, checksum warnings expected), all in MAME with `-video none` and a Lua probe
(`mame-probe.lua`) that dumps frame N and prints emulated frames/seconds; Commodore 64 (cc65, VICE x64sc), MSX (WLA-DX Z80,
openMSX with its bundled C-BIOS), and an original FPGA console (SystemVerilog, Verilator simulation, Yosys iCE40 synthesis).
Evidence is a changed frame between two capture points, the emulator's own frame rate (e.g. 59.923 NTSC, 60.606 arcade)
and PNG captures. `toolchain-probe.sh` lists which toolchain/emulator a row still lacks. Limits: PC Engine builds and boots
draws and animates after the n3b fix (zero-page `$0000` assembled as zero page, VBlank IRQ flag not enabled); VIC-20 autostart did not run; no real board runs; consoles needing a BIOS dump
or a toolchain download not yet performed are unbuilt.
## Sound chips for the other console profiles (2026-11-08, row 2875)

Hardware profiles `nes`, `snes`, `genesis` and `c64` join `gameboy-dmg`. Each names a `soundChip`, and a new
project gets that chip's driver as `src/apu.ts` (`packages/shared/src/game-engine-template-chips.ts`):

| Profile | Chip | Registers the driver writes |
| --- | --- | --- |
| `nes` | Ricoh 2A03 APU: 2 pulse, triangle, noise | `$4000-$400F`, `$4015` |
| `snes` | Sony SPC700 S-DSP: 8 BRR voices, ADSR, sample directory | voice registers, `KON $4C`, `DIR $5D` |
| `genesis` | Yamaha YM2612: 6 four-operator FM channels | address/data ports, `$28` key on |
| `c64` | MOS 6581 SID: 3 voices, pulse/saw/triangle/noise, ADSR | `$D400-$D418` |

(The SN76489 PSG of the Genesis and Master System is shipped as a chip template too.) Every driver is original
(no copied music or samples), exports `CHIP` and the same `MusicBox` as the DMG driver plus `renderPcm`, and
produces PCM only from the chip's own register writes. Limits: the emulations are register-level and
functional, not cycle-exact; the SID filter and the NES DMC channel are not modelled; SPC700 echo and noise
are not modelled. `saveMedia` follows the profile (cartridge SRAM; disc for `c64`). Proof: the register-to-PCM
pitch tests in `packages/shared/test/gameChips.row2875.test.ts` and the generated-project test in
`packages/services/test/gameEngineSoundChips.row2875.test.ts`. Playing these drivers inside a console
emulator is not done here.

## Playtest balance, two-client netplay and save media (2026-11-08, rows 2878, 2882, 2883)

- **Balance (2878).** Every playtest report carries one `balance` finding that judges the run as `too hard` (3 or more
  deaths), `not finished within the budget`, `too easy` (cleared without a death in under a quarter of the budget),
  `unevenly paced` (longest gap between gem pickups over three times the mean) or `balanced`, with deaths, gems, clear
  time and the pickup gaps in the message. Crashes (`crash`), softlocks (no progress for 600 frames) and unreachable gems
  keep their own findings; each finding names the recorded `gameplay.webm`.
- **Two-client netplay (2882).** `netplay` with `transport: "udp"` runs `gameEngineNetplaySession.ts`: two clients, each
  with its own copy of the portable core, UDP socket, prediction and rollback, exchange input datagrams through a relay on
  loopback that delays (latency plus jitter) and drops datagrams. UDP is unreliable, so every datagram repeats all inputs
  the peer has not acknowledged and carries an acknowledgement; a client stalls at 90 frames of unconfirmed prediction.
  It passes only when both clients end on the digest of the in-order reference. The report adds `transport` and the
  datagram counts. The Design canvas has a "Two-client network check" button beside "Netplay check". Both clients run in
  one Host process on separate sockets; a session between two machines is not built.
- **Save media (2883).** Capacity follows the profile: cartridge SRAM uses the profile's `saveBytes`, `memory-card` is
  128 KiB, `disc` uses the profile's `saveBytes` when its `saveMedia` is `disc` (Commodore 64: 170 KiB), `file` 64 KiB. The
  Game Boy console sample `tools/game-console/samples/gb-save.asm` (MBC1+RAM+BATTERY) runs in libmgba through
  `mgba-harness --sav FILE`: the first run saves counter 1, a second and third power-on read 2 and 3 from the battery file,
  and without the file every run starts at 1. Cloud sync is not built.

### Additional original console targets (2026-11-08)

`tools/game-console/prove-n3b.sh <outdir>` rebuilds and boots more original programs, again with no third-party engine,
BIOS dump or commercial ROM: PC Engine HuCard (WLA-DX HuC6280, MAME `pce`; the same card in Mednafen's SuperGrafx core),
Casio PV-1000 (WLA-DX Z80) and Emerson Arcadia 2001 (2650 machine code from `targets/arcadia/mk.py`), both in MAME with their open sets, Sega Pico (m68k-elf-gcc, MAME `pico` with its open-set BIOS present in the local ROM path), Watara Supervision (WLA-DX
65C02, MAME `svision`), WonderSwan (V30MZ machine code emitted by `targets/wswan/mk.py`, Mednafen), SNES LoROM (WLA-DX 65816,
Mednafen; the same image is what an SD2SNES/FXPak loads), Atari ST (m68k boot sector, Hatari with its bundled open EmuTOS),
Nintendo DS (arm-none-eabi-gcc plus a hand-written header, direct-booted in melonDS 1.1 with its built-in FreeBIOS) and a
TIC-80 cartridge (Lua; framebuffer read back by `pix()` inside the engine). `run-mednafen.sh` records with `-qtrecord` and
extracts frames; `run-hatari.sh` records a PNG AVI; `run-melonds.sh` captures the emulator window (needs Screen Recording
permission) and reads melonDS's own `[fps/fps]` title. Emulators and toolchains the Mac lacks are downloaded to
`/Volumes/ExternalModels/GameToolchains` (TIC-80 1.4.1, melonDS 1.1). Systems that need a BIOS dump, a licence or hardware stay
unbuilt and are recorded Partial with the exact blocker. A PlayStation PS-X EXE (`targets/psx/mk.py`) builds but Mednafen needs scph5500.bin; a TI-84 CE `.8xp` builds with the CE C toolchain (run needs an owner ROM); a visionOS RealityKit app compiles for the XRSimulator SDK (no simulator runtime installed). Mega Duck builds and runs but its LCD output was not made to draw.

## Store packaging: cartridge package (row 2886)

When the project holds a ROM it built for a cartridge console (`console/game.gb` or `console/game.gba`, for example from
the original samples of `tools/game-console/samples`), `buildStore` adds `store/<slug>/homebrew/cartridge/` to the homebrew
kit: the ROM, `cartridge.json` (platform, size, sha256, header title, header check byte expected and actual, Nintendo
logo check, padded media size), `label.svg` and `publisher-notes.txt`. The header arithmetic is the one hardware and
manufacturers use (`gameEngineCartridge.ts`). Without a ROM the kit says so and carries the disc image only. No BIOS,
firmware or third-party ROM is packaged; sending the package to a publisher is the owner's action.

### Sony, Nintendo 3D-era and Vita targets (2026-11-08)

`tools/game-console/prove-n8.sh <outdir>` boots original programs (no third-party engine, no BIOS or firmware dump, no commercial
ROM) built with the real open SDKs, which live on `/Volumes/ExternalModels/GameToolchains` and are reached through
space-free symlinks in `~/.orvlet-gametools/` (devkitPro and pspdev tool paths break on spaces):
- GameCube and Wii: devkitPPC r51 plus libogc 3.2.1 (`targets/gc/build.sh`, DOLs), Dolphin 2609b direct boot (HLE, no IPL).
- PSP: pspdev (psp-gcc, PRX plus EBOOT.PBP, `targets/psp`), PPSSPP 1.20.4 (interpreter; its JIT segfaults on this build).
- PS Vita: VitaSDK (arm-vita-eabi-gcc, VPK, `targets/vita`), Vita3K continuous build; the program needs no firmware.
- Nintendo 3DS: devkitARM plus libctru 2.7.1 (`targets/n3ds`, .3dsx), Azahar 2126.2.
- Nintendo 64: `targets/n64/mk.py` emits VR4300 machine code and a header with a padded (zero) IPL3 area; mupen64plus HLE-boots it.
- PlayStation: PCSX-Redux built from source, with OpenBIOS built from its source (`targets/psx`).
Each program measures its own frame rate (printed to the emulator log or drawn as digits) so the receipt shows the rate held.
Dolphin and the other GUI emulators are throttled by macOS App Nap when not frontmost; `NSAppSleepDisabled` is set for them.
Systems needing an owner-dumped BIOS or Windows-only emulators (original Xbox xemu, Xbox 360 Xenia, PS2 PCSX2) stay Partial
with the exact blocker.

### Console targets, second wave (2026-11-09)

`tools/game-console/prove-dconsole-all.sh <outdir>` rebuilds and boots more original programs
(no third-party engine, no copyrighted firmware, no commercial ROM) and writes the emulator's own
numbers to `summary.txt`:
- **Master System and Game Gear**: original Z80 mode-4 game (`targets/sms`) with a 16-colour CRAM
  palette, a 32x28 name table, a hardware sprite that moves every frame, scroll animation and a
  VBlank counter. MAME's `sms` driver requires a console BIOS file; `targets/sms/mkbios.py`
  writes an original open 128 KiB boot stub that only disables the BIOS overlay and jumps to the
  cartridge. The Game Gear driver boots the cartridge directly.
- **PC Engine**: original HuC6280 demo (`targets/pce`) that uploads a 4bpp tile, fills the 32x32
  BAT and cycles the VCE backdrop every VBlank. MAME `pce` reports 59.826 fps and two colours.
  (A larger 16-tile/scroll variant was built but did not draw; it is not in the tree.)
- **Playdate**: original C API game (`targets/playdate`) built with the free Panic SDK 3.1.2
  (`PLAYDATE_SDK_PATH`, devkitARM for the ARM device binary, clang/pkg for the simulator dylib) and
  run in the SDK Simulator. The captured frame shows ORVLET ORBS, score, ball/paddle and the
  simulator FPS counter at 49 after `pd->display->setRefreshRate(50)`. No Panic account is used;
  the simulator's one-time "Heads up!" dialog is dismissed with Return. A Lua variant
  (`targets/playdate-lua`) also builds with `pdc -sdkpath` but the C game is the proof.
- **Arduboy**: original Arduboy2 sketch (`targets/arduboy`) built with the Arduino AVR core. The
  Ardens run and the Ardens build (fails on a gifenc C-as-C++ narrowing error; rebuild with
  `-Wno-c++11-narrowing`) were not completed in this lane.
- **Mega Duck**: original SM83 game (`targets/megaduck`) that now executes: the image starts with
  `nop; jp $0150` at `$0000` (MAME's Mega Duck has no boot ROM) and uses the Mega Duck register
  map: LCDC `$FF10` with the Mega Duck bit order 0x91, BGP `$FF1B`, LY `$FF18`, and a scroll/palette
  step each frame. MAME `megaduck` reports 59.732 fps, two colours, frames differ.
- **Nintendo 64** (rewritten by lane t3-console, 2026-11-09): Orb Catch with its own N64 engine in
  C (`targets/n64/board.c`: 320x240 16-bit CPU framebuffer on the VI, joybus controller read over
  the SI, effect buffers on the AI, vertical-blank wait on `VI_V_CURRENT`, late steps counted with
  the COP0 Count register), built with Homebrew clang (MIPS II, o32) and lld by
  `targets/n64/build.sh`. `mkrom.py` packs two ROMs: `game-elf.z64` (open-source libdragon IPL3
  plus the program as an ELF, for ares and hardware) and `game.z64` (an original loader for
  emulators with a high-level PIF). The earlier hand-emitted demo stored 32-bit words on
  pixel-aligned addresses: an address error on a VR4300 and in ares, so the program restarted every
  frame and only the background appeared. The frame buffer and the game state are addressed through
  KSEG1 so an emulator that models the data cache shows them. `prove-ares-orb.py` plays it in ares:
  it reads `struct orb_game` through ares' GDB server (ticks per wall second, late steps) and posts
  F16..F19 key events (`keyhold.swift`) mapped to the pad in a private ares settings file, so the
  user's ares settings are never read or changed.
- **Azahar launch.** `run-azahar.sh` starts Azahar through its app bundle (`open -n --env HOME=...`).
  Run directly, the executable stops at a modal warning and never loads the game. Only the
  instance the script started is stopped, matched by its full command line as a fixed string.
- **Atari 8-bit**: original cc65 game (`targets/atarixl`, a 5,262-byte XEX) plus an 8 KiB 6502
  cartridge (`targets/atarixl/cart2.asm`) for Atari800 with the free Altirra OS ROM, extracted
  from the Atari800 source arrays and loaded with `-xlxe_rom altirraos_xl.rom -nobasic`; never a
  copyrighted Atari ROM. The XEX does not load under the Altirra OS's `-run` path; the cartridge
  boots the OS and is the intended path.
- **DOS**: original NASM `.COM` (`targets/dos`), VGA mode 13h, VCOUNT-paced; DOSBox Staging 0.83
  runs it at the mode's 70.086 Hz, and two window captures differ (1407/1441 colours).
- **Atari 5200**: original cc65 cartridge (`targets/a5200`) builds; the boot run stays blocked on
  the console BIOS.
- Emulators and toolchains are downloaded to `/Volumes/ExternalModels/GameToolchains`; the extracted
  Playdate SDK and Ardens checkout are reached through the space-free `~/.orvlet-gametools/`
  symlinks. Systems that need an owner-dumped BIOS (Atari 5200/7800/Lynx/Jaguar, Sega CD, Saturn,
  32X, Neo Geo CD, PS2, Xbox) stay unbuilt and are recorded with the exact dump in the receipt.

### Arcade boards with their own MAME driver entries (2026-11-09, row 2857)

"Orb Catch" is one original game (catch a falling orb with a paddle; coin, start, score, lives)
with three from-scratch board engines in `tools/game-console/targets/arcade-orbs/`. The rules live
once in `common/orbgame.h`; each `board.c` is that board's whole engine (video, sprites, input,
sound, vertical-blank wait). The art (`common/art.py`: a hand-entered 5x7 letter set, an orb, a
paddle) is packed into each board's ROM format by `mkroms.py`. `build.sh <outdir>` builds:
- **orvpuck**: Z80 Puck-class board, SDCC, interrupt mode 1, 28x36 tiles on the rotated monitor,
  hardware sprites, wavetable sound, its own colour, lookup and waveform PROMs.
- **orvcps**: CPS1-class board, `m68k-elf-gcc`, scroll-1 text layer, 16x16 objects, palette RAM,
  CPS-B-21 default registers, and a Z80 + YM2151 sound program (SDCC assembler).
- **orvneo**: Neo Geo MVS, built with ngdevkit (its GCC, crt0, linker script and register header),
  fix-layer text, line sprites and a Z80 + YM2610 sound program. The system ROMs are ngdevkit's
  open-source nullbios, copied from the installed ngdevkit at build time; no SNK BIOS is used and
  none is downloaded. `neogeo/setup-ngdevkit.sh` installs ngdevkit from the project's own release
  bottles (hash-checked) into a private folder; it does not change Homebrew's tap trust.

**Decision: driver entries, not a fork of the board emulation.** The row asks for "the game's own
driver configuration". `tools/game-console/mame-driver/` holds one `orvlet_<board>.ipp` per game
(ROM set with the build's own CRC and SHA-1, inputs, `GAME` line), generated by `gen-ipp.py` from a
build. `apply-driver.py` installs them into an upstream MAME 0.289 source tree: one `#include` at
the end of each stock board driver, the set names in `mame.lst`, and one CPS-B table row for
`orvcps`. `build-mame.sh` builds the `orvlet` subtarget (`SOURCES=` pacman, cps1 and neogeo
drivers). The board emulation itself stays MAME's; nothing from MAME is vendored in this
repository. With these entries MAME loads each set by its own name with no checksum warning and
`-verifyroms` accepts it. `orvneo` has no parent BIOS set: its entry declares the nullbios files.

**Build rules found by the first full build (2026-11-09).** The MAME source tree
must sit in a path with no space (the `SOURCES=` project generator fails otherwise; `build-mame.sh`
refuses such a path), the system-library flags need Homebrew's include and library folders, and
SQLite stays MAME's bundled copy (the macOS SDK one has no extension loading). The driver include
is relative to the board driver's folder. `orvcps` has its own graphics mapper
(`mapper_orvcps`: one flat bank for every tile type); the stock `cps2` mapper sends scroll tiles
to a second bank and sprites nowhere. The CPS1 board copies the palette out of video RAM only when
the palette base register is written, with the page mask already in CPS-B `0x30`, so the engine
writes that register last at start-up and again every vertical blank.

**Frame-rate rule.** `struct orb_game.ticks` counts game steps (one per vertical blank) and is
shown on screen as `TICK`. `mame-arcade-probe.lua` reads it from work RAM over 1,200 screen frames
and reports ticks per emulated second (`gameTickHz`) and the count of late steps; it also inserts
a coin, presses start, checks that the paddle follows left and right, and then steers the paddle
from the game's own state so the score rises. The emulator's video rate alone is never the claim.

### FPGA console with MiSTer and Analogue Pocket wrappers (2026-11-09, row 2872)

`tools/game-console/targets/fpga/orbcon/` is the Orb Console, a from-scratch console in SystemVerilog
(the earlier `targets/fpga/console.sv` had video and audio but no CPU and stays for the old proof):
- `rtl/oc16_cpu.sv`: OC16, an original 16-bit CPU (eight registers, 16-bit instructions, 1,024-word
  program ROM, 4-entry return stack). `ocasm.py` is its assembler.
- `rtl/orbcon_video.sv`: 640x480 timing at 25.175 MHz (59.94 Hz) showing a 320x240 picture: 40x30
  text cells with an 8x8 glyph ROM and three 16x16 sprites. `rtl/orbcon_audio.sv`: two square-wave
  voices. `rtl/orbcon_core.sv` joins them with work RAM and the I/O registers.
- `game.oc16`: Orb Catch in OC16 assembly, the program ROM. Work RAM words 0 and 1 are the game's
  tick counter (shown as `TICK`).
- `mister/OrbCatch.sv`: the MiSTer `emu` module. Its port list is the framework's own
  `sys/emu_ports.vh`. `mister/setup.sh` assembles the Quartus project around a pinned checkout of
  the MiSTer framework and sets the template PLL to 25.175 MHz.
- `pocket/core_top.sv`: the Analogue Pocket openFPGA `core_top` (video with one-clock sync pulses,
  I2S audio from `pocket/orbcon_i2s.sv`, controller, host bridge). `pocket/dist/` is the core
  package (APF JSON files); `pocket/setup.sh` assembles the Quartus project around a pinned
  checkout of Analogue's core template, and `pocket/check.py` compares the port list with it.

**Decisions.** The vendor frameworks are fetched at pinned commits when a project is assembled and
are never stored in this repository. The console RTL and both wrappers are dual-licensed
`Apache-2.0 OR GPL-2.0-or-later` so a MiSTer build (GPL framework) can be distributed. The open
flow covers simulation (Verilator, `sim/run.sh core|mister|pocket`) and synthesis (Yosys,
`synth.sh`: iCE40, and Cyclone V for the console and both wrappers with the vendor modules as
black boxes). A bitstream for either board needs Quartus Prime (vendor PLL, HPS and scaler IP) and
a board run needs the hardware: both are the owner's. The simulation stand-ins for the framework
modules (`*/sim_models.sv`) only supply a joystick word, a pass-through clock and a reset release.

**Frame-rate rule.** `sim/tb.cpp` plays the game through the selected top's own pins and reports
game ticks per second of console clock (`gameTickHz`), never the video timing alone.

### Linux and Steam Deck, Meta Quest and Apple Vision Pro (2026-11-09, row 2860)

`tools/game-console/targets/orb-native/` holds Orb Catch for the modern open platforms. The rules
are the same `orbgame.h`; `common/orbscene.h` is the board (a 40x25 text grid and three sprites
on a 320x200 playfield) and turns the game into coloured quads; `common/orbvk.h` is this game's
own Vulkan renderer (one pipeline, a vertex buffer rebuilt each frame, a 4x4 transform).
- **Linux and Steam Deck** (`linux/main.c`): XCB window, FIFO swapchain, off-screen render target
  copied to the swapchain, keyboard input, a 60 Hz absolute-deadline game loop. `linux/Dockerfile`
  builds it natively and for x86-64 (the Steam Deck's architecture) on Debian with Mesa's CPU
  Vulkan driver; `linux/run-tests.sh` runs it under Xvfb with real X key events (xdotool), with
  scripted play, and starts the x86-64 binary off-screen. `linux/prove.sh` is the host side and
  can use its own colima VM kept on the external drive.
- **Meta Quest** (`xr/main.c`): an OpenXR session with the Vulkan binding
  (`XR_KHR_vulkan_enable2`), a stereo projection layer showing the playfield as a panel 2.5 m
  ahead, Touch and simple-controller bindings. The same file builds as a Linux program, run on
  Monado's simulated headset to validate the OpenXR code without hardware, and as the
  NativeActivity library of the Quest APK (`android/build-apk.sh`: NDK clang, `aapt2`, `zipalign`,
  `apksigner`, no Gradle; the Khronos loader AAR from Maven Central is packaged). The script
  validates the APK statically (manifest categories and permissions, arm64 library, imports,
  signature). **Decision:** validation without a headset is this static check plus the Monado
  run of the same source; a run on a headset is the owner's.
- **Apple Vision Pro** (`visionos/`): a volumetric RealityKit scene (orb, paddle, walls) with a
  SwiftUI ornament for the score lines, drag and tap gestures and game-controller input; the C
  rules are linked in through `orbcore.h`. `visionos/build.sh` builds the Simulator app bundle
  with the command-line tools. One game step runs per RealityKit scene update.

**Frame-rate rule.** Every build counts its own game steps against a monotonic clock and prints
`PROBE {... "gameTickHz": ...}`; the Linux build also counts steps that missed their 1/60 s slot.
The OpenXR build reports the runtime's display rate next to it.

## Emulator debugger tools (row 2880)

One implementation serves two surfaces; there is no second decoder, session or ROM builder.

- **Harness.** `packages/services/src/game-studio/consoleDebuggerSource.ts` holds a C session program as source text.
  It is compiled on first use with the Mac's clang against the user's own libmgba (MPL-2.0, dynamically linked,
  never bundled) and cached by source hash. One process holds one Game Boy (SM83) or GBA (ARM7) machine and answers
  line commands on stdin with one JSON line each: `break`, `unbreak`, `watch`, `unwatch`, `cont`, `step`, `frames`,
  `keys`, `reset`, `regs`, `read`, `write`, `cycles`, `shot`, `quit`. Breakpoints stop *before* the instruction;
  watchpoints (at most 16 bytes) stop *after* the instruction that changed a byte; reads are side-effect free
  (`rawRead8`); `cycles` single-steps whole frames and reports cycles spent executing rather than halted, per
  frame, plus the cycles inside an optional START..END span. ARM PC is reported as the instruction about to
  execute (the pipeline offset is removed in the harness).
- **Owner and admission.** A debugger session is a bounded child process group of the window's Local Host game
  service, like every other run. One session per ROM path; when the ROM file changes (size or mtime) the machine
  restarts from power-on and breakpoints given by symbol name are re-resolved against the new symbol file —
  ones that no longer resolve are dropped and reported, never silently kept at a stale address. The harness is
  never downloaded: a missing libmgba, RGBDS or `arm-none-eabi-gcc` is an error naming the install the user
  performs. No BIOS, firmware or third-party ROM is used; the GBA build pads past 256 KiB and fixes the header
  complement so libmgba's built-in BIOS replacement runs it.
- **Decoded views.** `consoleViews.ts` is pure: bus bytes in, records and RGBA pictures out. For the Game Boy:
  the 384-tile sheet, the 256×256 background map with the visible 160×144 window outlined, all 40 sprites
  (position, tile, palette, flips, whether the hardware draws them, opaque-pixel count and the colours actually
  shown) and the BGP/OBP0/OBP1 palettes. For the GBA: one 512-tile character block, all 128 sprites (shape/size
  table, 4-bit and 8-bit colour, 1-D and 2-D mapping) and the 32 sixteen-colour palettes. The layouts are the
  public hardware ones.
- **Agent tools.** The bundled MCP stdio server `orvlet-game-tools` (listed in Settings > MCP like the media
  server; the user saves it; every call passes the normal tool approval) exposes eleven tools:
  `emulator_build_rom`, `emulator_run`, `emulator_breakpoint`, `emulator_watch`, `emulator_continue`,
  `emulator_step`, `emulator_read_memory`, `emulator_write_memory`, `emulator_view`,
  `emulator_cycles_per_frame`, `emulator_symbols`. The server speaks newline-delimited JSON-RPC written from the
  public MCP specification (no SDK dependency, no socket). Every path is resolved with `realpath` and refused
  outside the workspace the server serves, symlinks included. Addresses may be symbol names from the build's
  `.sym` (RGBDS) or `.elf` (GNU nm) file. Every tool result carries text, so a text-only model is never left
  with a picture alone; view PNGs are also saved under `<rom folder>/debugger/` inside the project.
- **User surface.** The Host request `debugger` (shared protocol in `packages/shared/src/game-engine-mode.ts`,
  runtime-validated) builds the project's console source if needed, runs a bounded number of frames and returns
  the same decoded views (pictures as base64 PNG, size-bounded like the playtest video) plus the per-frame cycle
  summary. The design canvas shows them in a debugger panel: screen, tiles, background, sprites, palettes,
  registers and the cycle load against the frame budget. The renderer holds no session state and spawns nothing.
- **Proof game.** `tests/fixtures/game-debugger/lantern.asm` is an original Game Boy game with two seeded,
  diagnosable defects: OBP0 is written 0, so the lantern sprite draws flat white; and `draw_floor` rewrites the
  whole background map every tick through a STAT-waiting VRAM write, so one main-loop pass costs more than a
  frame. The row is proven when an agent, using only these tools, finds both causes from the views and cycle
  counts, fixes the source, rebuilds, and the re-measured palette, sprite pixels, ticks per 120 frames and
  cycles per pass pass — measured by the fixture itself, not by the agent's claim.

## Game tools for the agent (rows 2844, 2846, 2874, 2877, 2881)

The same bundled server carries the native-engine tools of the remaining game rows, each confined to the
workspace and using only toolchains already on the Mac:

- **Bespoke native engines (2844).** From a user-approved engine design (`.orvlet/game/engine-design.md`, see
  "Vocabulary"), the agent writes a new engine for that game alone in Swift, C++ or Rust, talking to Metal
  directly, with no third-party engine. The emitter in `packages/services/src/game-studio/nativeEngine.ts`
  derives the module set from the design: a 2D tile game gets a tile renderer, a level format and platformer
  physics; a 3D game gets a mesh pipeline, depth-tested renderer and sphere physics. Two different designs
  produce two structurally different source trees (different files, formats and shaders), each with its own
  game loop, input, synthesised audio, asset pipeline and a headless self-test that renders real Metal frames
  and reports them. Compile success alone is never reported as a working game: the proof is the self-test's
  own frame report.
- **Generated level and tilemap editor (2877).** Each generated engine declares its own level format; the
  editor is generated for that format (tile size, layers, entity kinds from the engine design), served on
  loopback by the Host like the shared editor, and a save is accepted only after the engine's own headless
  `--check-level` validates the bytes. The saved level then loads and plays in that engine. An editor for one
  game's format never opens another game's level.
- **Original assets within console limits (2874).** A local image model served by the Orvlet Engine generates
  the art; the import quantises it to the target profile's real limits (palette size, colours per tile, tile
  and sprite size) for more than the DMG target, writes the atlas into the game, and the existing hardware
  constraint checker must pass the imported set. Procedural generation stays as the offline fallback and is
  labelled as such; the row is proven only with a real model run.
- **Apple Silicon performance (2846).** Each generated engine measures itself on this Mac: raw frame times
  (never a single average), the chip and memory identity, resident memory, and a frame-time graph, written to
  the project's run record. Where the design needs ML, the engine runs it on the GPU through Metal
  (MPSMatrixMultiplication for the steering perceptron) and the report names the backend and its
  evaluation count. The
  agent's optimisation loop changes only the engine's tuning constants and re-measures; a tuning that does not
  improve the measured frame time is reverted, and the record keeps both measurements.
### Executed (2026-11-10)

`packages/services/test/nativeEngine.row2844.test.ts` ran green with no skips: two designs
(Ember Run, Swift tile-platformer-2d; Starfall Run, C++ flight-3d) scaffolded structurally
different source trees (different files, OLVL vs OFLD formats, shaders), compiled with the local
toolchains, and each rendered 300 real offscreen Metal frames with GPU time, a non-silent synth
and, for the Swift engine, MPSMatrixMultiplication steering evaluations. The profile kept raw
samples with percentiles and the frame-time SVG; the tuning loop tried four Starfall choices,
kept Instanced draw mode (0.455 -> 0.356 ms mean) and reverted the rest, recording both sides. A
windowed Ember profile presented 240 frames on the 144 Hz display with 0 frames over the 60 fps
budget. Evidence: `docs/parity-workstreams/receipts/row2844-20261110-w3-diff2/` and
`row2846-20261110-w3-diff2/`.

- **One design, many targets (2881).** One game design is realised per target with its own generated engine —
  macOS (Swift/Metal), Game Boy (SM83 assembly), GBA (C) and web — never one shared engine wrapped four ways.
  The Host records a keeps/adapts matrix: for each target, which mechanics, art and audio the version keeps as
  designed and which it adapts to the target's limits, each row backed by that target's own build and run
  receipt.

### Per-engine editor qualification (row 2877)

The source-desktop proof must open the existing Engine level editor through GameEngineBar for
two generated native games: the Swift tile engine's OLVL level and the C++ flight engine's OFLD
field. Setup may use the existing scaffolder and compiler; editor opening, editing and successful
saving must use the production Host route and actual generated page controls. A direct successful
HTTP injection or the older shared TypeScript editor does not establish that journey.

After each save, retain the engine's own checker result, the changed format bytes, and a native
run that loads those exact bytes, reports their matching digest and renders real Metal frames.
Closing and reopening the editor must read the saved bytes. A request with the other engine's
model must refuse without changing the saved file. Record setup helpers separately from the
in-app actions, preserve the full original criterion, and make no image-model or other-target
qualification claim from this editor proof.

The owning editor serializes saves per resolved target file in its existing persistence helper.
Each operation exclusively creates and owns a separate scratch file, closes it before
the engine checks it, and renames only those validated bytes. Cleanup cannot remove another
operation's file. A rejected save preserves the last accepted level; failed operations do not
block later saves. Different target files remain independent. Each generated page also guards
and disables its Save control while that request is in flight. No second accepted-level store
or new protocol is introduced.
Exclusive staging also protects validated bytes when independent persistence instances address
the same file; serialization does not claim an ordering across separate processes.

### Chosen native port targets (row2881)

The bundled `engine_port_design` agent tool is the production entry point for the separate
Swift/Metal, SM83 Game Boy, C GBA and standalone web implementations. It accepts an explicit,
nonempty, unique subset of `macos-native`, `game-boy`, `game-boy-advance` and `web`; omitted targets
retain all four for existing callers. Validate the complete selection before creating output or
launching a compiler. Build and run only selected targets and write their actual engine identities,
keeps/adapts and receipts into the side-by-side matrix. The retained qualification design is the
run/jump/collect/beacon platformer; arbitrary game designs are not inferred from a title.

The existing stdio MCP owner serializes calls. Each port call resolves its requested new output
inside the served workspace through the existing containment helper, with an existing parent.
It never falls back to the workspace root after path admission fails. Exclusively create the
output directory; an existing directory, file or link refuses without replacing any content.
A failed build retains its partial output for inspection and requires a fresh output path for
retry. No second job or project owner, model download or network operation is introduced.

The desktop GameEngineBar's legacy portable-project copy path remains distinct and does not
establish per-target native-engine qualification. Native acceptance must exercise the bundled
MCP server through initialize/tools-list/tools-call on stdio, retain actual compiler and native
or emulator execution receipts, screenshots, and inspect the generated matrix. The Mac receipt records
an idle initial state and an explicit input track; its played state must change a control-sensitive
field (horizontal position, collection, lives or game state), not merely a frame counter. Web simulation alone is not
browser-rendering evidence. Preserve the full unchanged original criterion before review.

## Extended console, retro computer, handheld, calculator and FPGA targets (rows 2852, 2853, 2856, 2858, 2859, 2864, 2865, 2867, 2871, 2872)

`@orvlet/shared/game-engine-extended-targets` defines the typed, runtime-validated catalog of all ten
reopened open-source hardware target groups alongside a fail-closed BIOS/firmware policy guard
(`assertOpenBiosPolicy`) that refuses copyrighted BIOS filenames and remote BIOS downloads while
permitting open replacements (`FreeBIOS`, `C-BIOS`, `EmuTOS`, `Altirra`, `AROS`, `OpenBIOS`) or
owner-supplied local dumps where a platform requires one.

`@orvlet/services/game-engine/gameEngineExtendedTargets` discovers installed open toolchains and
emulators on `PATH` (`detectExtendedGameTargets`) and executes reproducible CPU-only build,
header-verification, synthesis, and simulation pipelines without third-party game engines or
copyrighted ROMs:

- **Nintendo 3D era (`#2852`):** freestanding ARM9 (`-mcpu=arm946e-s`) and ARM11 (`-mcpu=mpcore`)
  kernels compiled with `arm-none-eabi-gcc` + `arm-none-eabi-objcopy`, paired with `ares` / open
  emulator detection.
- **Sega (`#2853`) and Sega add-ons (`#2865`):** 68000 Genesis/Mega Drive (`SEGA MEGA DRIVE ` header
  at `0x100`) and Sega Pico (`SEGA PICO       ` header at `0x100`) ROMs compiled with `m68k-elf-gcc`
  + `m68k-elf-objcopy`, plus Z80 Master System / Game Gear ROMs (`TMR SEGA` header at `0x7FF0`)
  compiled with `sdcc -mz80`.
- **NEC, SNK, Bandai and others (`#2856`):** Z80 ColecoVision cartridges (`0xAA 0x55` header) via
  `sdcc -mz80` and PC Engine / HuC6280 / WonderSwan toolchain and `mednafen`/`mame` detection.
- **Retro computers (`#2858`):** Commodore 64 `.prg` (`0x0801` load header) and Apple II binaries
  via `cl65`, MSX Z80 cartridges (`AB` header) via `sdcc -mz80`, and VGA mode 13h DOS `.com`
  binaries via `nasm -f bin` with `dosbox`/`mame` detection.
- **Fantasy and indie handhelds (`#2859`):** validated open-source TIC-80 `.lua` game cartridges
  (`assembleTic80LuaCartridge`, `validateTic80LuaCartridge`) alongside Playdate/Arduboy target
  descriptors (PICO-8 playback requires the owner's PICO-8 license).
- **Nintendo oddities (`#2864`):** Famicom Disk System 6502 assembly objects via `ca65` and Mega
  Duck / RGBDS target detection.
- **More handhelds (`#2867`):** Watara Supervision 65C02 objects via `ca65 --cpu 65c02` alongside
  WonderSwan / `mednafen` / `mame` target descriptors.
- **Graphing calculators (`#2871`):** open-source TI-84 Plus CE C template and `.8xp` TI-variable
  container checksum builder (`**TI83F*` header), keeping emulator playback gated on owner-dumped
  ROMs where required.
- **FPGA hardware (`#2872`):** from-scratch Verilog mini-console (`orvlet_mini_console.v`: 160x120
  60 Hz scanout sprite generator + square-wave audio divider) synthesized with real `yosys`
  (`synth_ice40`, reporting LUT4/cell counts) and simulated with real `verilator --cc --exe --build`
  over 3 frames, proving varied pixels and inter-frame motion; real FPGA board runs remain the
  owner's.
- **Owner-BIOS-blocked pre-build pipelines (`#2855, #2868, #2869, #2870`):** `buildOwnerBiosBlockedTarget`
  also compiles real CPU homebrew artifacts for Atari 2600 (`dasm`), Atari 5200 & Lynx (`cl65`),
  Atari 8-bit `.xex` (`cl65 -t atari`, `0xFF 0xFF` header), Atari ST `.prg` & Sharp X68000 (`m68k-elf-gcc`,
  `0x60 0x1A` header), Mattel Aquarius (`sdcc -mz80`), and BBC Micro (`ca65`) while keeping all six
  BIOS-gated rows (`#2854, #2855, #2866, #2868, #2869, #2870`) honestly `Blocked on owner` and
  refusing every proprietary BIOS filename in `assertOpenBiosPolicy`.

### Playable proofs on open firmware (2026-12-11, rows 2856, 2858, 2859)

Original "Orb Catch" sources (own code, no third-party ROMs) live under `tools/game-console/targets/`:
`amiga/` (m68k bootblock ADF, runs on the open AROS ROM in FS-UAE), `zxspectrum/` (Z80 `.sna`, runs on the
open GPL Open82 ROM in MAME), `colecovision/` (Z80 cartridge plus an original 8 KiB boot stub standing in
for the console BIOS in a private MAME rompath), `pico8/` (PICO-8 cart run with the open fake-08 clone) and
the Arduboy sketch (run headless in Ardens).

Each game keeps a tick counter, paddle position and score in known RAM or on screen. Probes read them
(`mame-tick-probe.lua`, `mame-zx-probe.lua`, `ardens-probe.cpp`, `prove-pico8.py`, `prove-amiga.py`) while
holding left/right input, so a receipt shows real frame rate and real input response. Probes only read state;
they never replace the emulator. Boot-stub ROMs are original code and are never presented as the vendor BIOS.
A PICO-8 run on the licensed player stays an owner step; the fake-08 run is a near-equivalent. Systems that
need a vendor BIOS or ROM dump stay `Blocked on owner`; no copyrighted firmware is downloaded.
