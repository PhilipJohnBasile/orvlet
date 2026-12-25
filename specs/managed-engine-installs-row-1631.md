# Managed external engine installs (row 1631)

## Goal

Orvlet can install an external local inference engine for the user, pinned to a reviewed
upstream revision, build it on this Mac, start and stop it on demand, update it to a newer
reviewed revision while keeping the previous build, and roll back. The first engine is
llama.cpp (`llama-server`, Metal build); ComfyUI uses the same record, update and rollback
machinery with its own recipe.

This is optional local infrastructure the user chooses. Orvlet never installs, updates or
starts an engine on its own, never contacts a vendor service, and never changes an engine the
user installed some other way (Homebrew, a manual build, anything on `PATH`).

## Recipe catalog

The catalog is checked in (`packages/shared/src/managed-engine-installs.ts`,
`MANAGED_ENGINE_RECIPES`). It is the only source of revisions; there is no remote catalog, no
"latest" lookup and no update check. Adding a revision is a source change that a maintainer
reviews (the release tag, its commit and the build recipe) before it ships.

Each recipe names:

- the engine id (`llama.cpp`, `comfyui`), display name and license file to keep;
- the source repository URL (HTTPS, public upstream);
- the reviewed revisions, oldest first, each with a full 40-character commit SHA and the
  upstream release tag it was taken from;
- the build kind and its exact steps;
- the loopback port and the start arguments;
- a disk estimate shown in the preview.

Pinned revisions (2026-10-20):

| Engine | Tag | Commit |
| --- | --- | --- |
| llama.cpp (`https://github.com/ggml-org/llama.cpp.git`) | v0.6.0 | `d81235049384534c167caea52b85a694f6103d14` |
| llama.cpp | v0.7.0 | `620d2225cc436ab0b001e3200e590e3b286ef9ab` |
| ComfyUI (`https://github.com/Comfy-Org/ComfyUI.git`) | v0.42.0 | `355cd6b14c92c19ac3188fe528e47a3f21ef5178` |
| ComfyUI | v0.42.1 | `63be2f9b82ad0dac88a7ceaa28a9cf3154125a18` |

The commits were read from the upstream tags with `git ls-remote` (annotated llama.cpp tags
are peeled to their commit). The tag is informational; only the commit is trusted.

## Install record

One record per engine at `<data>/engines/<engine>/install.json` (mode 0600, written to a
temporary file and renamed, so it is never half-written). It is the single "current pointer":

```text
{ version: 1, engine, current?: Build, previous?: Build, modelPath?, updatedAt }
Build = { revision (40-hex SHA), tag, recipeVersion, installPath, executablePath,
          executableSha256, sourceUrl, builtAt, buildDevices[] }
```

`installPath` is `<data>/engines/<engine>/<revision>/`. Only directories the record names are
ever removed, and only inside `<data>/engines/<engine>/`.

Main validates the record with zod on every read; a record that does not parse is reported as
damaged and left in place (never silently reset). A build directory that still contains the
`.orvlet-incomplete` marker is not an install.

## Ownership

- **Main owns installs and the engine process.** `packages/desktop/src/main/managedEngines/`:
  `managedEngineManager.ts` is the single owner of install state and of the process it starts;
  operations run one at a time per Main on one promise chain. `managedEngineInstaller.ts` plans
  and runs the recipe steps, `managedEngineSetup.ts` finds tools and builds the preview,
  `managedEngineStore.ts` reads and writes the record, `managedEngineProcess.ts` runs each
  command, `managedEngineServer.ts` starts the engine, `managedEngineStatusView.ts` holds the
  per-engine state and its status view, `managedEngineHost.ts` reads free space and
  `xcode-select -p`, `managedEngineContract.ts` declares the commands, and `managedEngineIpc.ts`
  wires IPC (and Main's GGUF open dialog). The contract is `@orvlet/shared/managed-engine-installs`.
- Tool lookup never opens the Command Line Tools installer: `/usr/bin/git` and `/usr/bin/python3`
  are used only when `xcode-select -p` names a developer folder, because without one they are
  installer shims. cmake is looked up in `PATH`, `/opt/homebrew/bin`, `/usr/local/bin` and
  `CMake.app`.
- Build steps inherit only an allowlist of the user's environment (home, user, shell, `PATH`,
  locale, temporary folder, `DEVELOPER_DIR`, proxy and CA variables, and `PIP_*` for ComfyUI);
  the engine itself gets only `HOME`, `PATH`, `TMPDIR` and `LANG`.
- The renderer calls `IPlatformService.managedEngines` through `useManagedEngines`. It never
  names a path, a URL, a revision outside the catalog or a command: requests carry an engine id
  and a revision from the catalog, and Main checks both.
- Status is broadcast to every window after each change; status reads never broadcast, so the
  page cannot loop.

## Operations (explicit user actions only)

### Managed removal

See `in-app-inference-engine-lifecycle-row-3249.md` for bounded removal, recorded recovery and
retention across the reviewed recipes. Compact builds have a fixed layout. Sealed ComfyUI builds
remove only inventoried code and preserve models, workflows, custom nodes and other user data.
Legacy ComfyUI builds without a valid seal refuse removal. Main's existing manager owns both
the install record and the explicit recovery commands.

### Acceleration components and compatibility

The engine-management inventory also covers acceleration methods and their required components,
including DSpark, DFlash, EAGLE, MTP and external draft models. A method is not itself a server:
show the owning runtime, target-model identity, required draft checkpoint, platform, license and
verified compatibility separately. An unknown or unsupported pairing must not be advertised as
working. Installation, update and removal of a separately managed component are explicit actions;
existing external installations and user-owned checkpoints remain outside their removal scope.

Installed, loadable, correct, and faster are distinct states. Any speed recommendation must use
measured comparable runs and retain the quality and memory evidence; an untested accelerator must
not be selected automatically. Model downloads use the user's chosen model storage location and
are not a side effect of installing an engine or enabling an acceleration method.

See `acceleration-component-provenance-row3250.md` for Model Library acquisition,
native load selection and the offline pair comparison contract.

### Engine operations

1. **Preview** (no network). Main returns the revision (tag and full commit), the source URL,
   every command it will run, the install folder, the disk estimate and free space, the tools
   it found (`git`, `cmake`, a C++ compiler for llama.cpp; `python3` ≥ 3.10 for ComfyUI) and
   the engines of the same kind already on this Mac that it will not touch (for llama.cpp:
   every `llama-server` on the user's login-shell `PATH`, `/opt/homebrew/bin`,
   `/usr/local/bin`). Install is offered only from the preview.
2. **Install / Update** (network use: the source fetch and, for llama.cpp, its prebuilt web UI). Refused while Work offline is
   on and while an operation runs. Steps, each a child process in its own process group behind
   the parent-death watchdog, output kept as a bounded tail:
   1. create an exclusive revision directory with the `.orvlet-incomplete` marker. A new private
      attempt directory is used when the canonical revision path already exists;
   2. `git init`, then `git fetch --depth 1 --no-tags <url> <commit>` with
      `GIT_TERMINAL_PROMPT=0`, no system or global git configuration and no hooks;
   3. `git checkout --detach FETCH_HEAD`, then `git rev-parse HEAD` must equal the pinned
      commit, otherwise the install fails with both values and the directory is removed;
   4. build:
      - llama.cpp: `cmake -S src -B build -DCMAKE_BUILD_TYPE=Release -DGGML_METAL=ON
        -DGGML_METAL_EMBED_LIBRARY=ON -DBUILD_SHARED_LIBS=OFF -DLLAMA_CURL=OFF
        -DLLAMA_BUILD_TESTS=OFF -DLLAMA_BUILD_EXAMPLES=OFF -DLLAMA_USE_PREBUILT_UI=ON
        -DLLAMA_BUILD_UI=OFF`, then
        `cmake --build build --config Release --target llama-server -j <cpus>`; the binary and
        the license are copied to `bin/` and `LICENSE`, and `src/` and `build/` are removed. The
        build step is the second network step: llama.cpp's build provisions llama-server's web UI
        by downloading its prebuilt archive from upstream's Hugging Face bucket `ggml-org/llama-ui`
        (checked by upstream's script against the published SHA-256; npm is never run). The
        preview marks that step `(network)` and says so in a note. Recipe version 2;
      - ComfyUI: `python3 -m venv venv`, then `venv/bin/python -m pip install -r
        src/requirements.txt` (this downloads Python packages from the user's configured pip
        index; the preview says so); the source stays in `src/`;
   5. verify: llama.cpp `llama-server --version` must exit 0 and `--list-devices` must list a
      Metal device (otherwise the build is not a Metal build and the install fails); ComfyUI
      `venv/bin/python -c "import torch"` must exit 0;
   6. compute the executable's SHA-256 and seal the applicable inventory. Stop the managed child
      and observe its exit before publishing the atomic record: the old `current` becomes
      `previous` and the new build becomes `current`. Remove the marker after publication.
      Unreferenced builds remain in their existing directories.
   Cancel ends the step's process group and removes the incomplete directory; nothing in the
   record changes. A failure leaves the previous record untouched. Installing the revision that
   is already current is refused; "updating" to the revision that is `previous` swaps the two
   without fetching.
3. **Roll back.** Verifies the retained destination before atomically swapping `current` and
   `previous`. Any owned engine must exit before the swap. The action uses local files only.
   Rolling back again restores the newer build if it still verifies.
4. **Choose model** (llama.cpp). Main shows the open dialog for one `.gguf` file and saves its
   path in the record. The renderer never sends a path.
5. **Start / Stop.** Start runs the current build's executable directly (no shell) behind the
   parent-death watchdog in its own process group:
   - llama.cpp: `llama-server -m <model> --jinja --host 127.0.0.1 --port 8080` (`--jinja` applies the
     model's chat template, which tool calling needs); ready when
     `GET /health` answers 200 (up to 180 s for the model load);
   - ComfyUI: `venv/bin/python src/main.py --listen 127.0.0.1 --port 8188`; ready when
     `GET /system_stats` answers 200.
   Port 8080 is the default of the existing llama.cpp provider template and of row 905 local
   runtime detection, so a started engine appears there as llama.cpp and **Add as provider**
   works unchanged. If the port already answers (for example the user's own `llama-server`),
   Start is refused and nothing is signalled. Stop and quit send SIGTERM, then SIGKILL to the
   group after 10 s. Nothing is started at launch or restarted after an exit.

6. **Open web UI.** While Orvlet's own build is running (state `running`, a server this manager
   started and saw become ready), the engine row offers **Open web UI**. The renderer sends only
   the engine id (`ManagedEnginesOpenWebUi`, strict `{ engine }` schema); Main builds the URL from
   the recipe's loopback address and its `webUiPath` (`/` for both llama.cpp's built-in
   `llama-server` page and ComfyUI's graph editor) and hands it to Electron
   `shell.openExternal`, which opens the user's default browser. It is refused, and opens
   nothing, while the engine is stopped, starting, failed or not installed, and it never opens
   a user's own engine that happens to answer on the same port. No network beyond loopback.

## Local runtime detection and the memory lease broker

- Settings → Local models shows a **Managed engines** group with each recipe's state, and the
  llama.cpp entry under **Not running** offers **Start** for an installed managed build when
  port 8080 is free.
- **Enroll for memory leases** enrolls the managed engine in the row 1628 broker
  (`specs/unified-memory-lease-broker.md`) with runtime `llama.cpp`, its loopback address,
  unload method `none` (a single-model `llama-server` has no unload API) and the managed start
  command (absolute executable and arguments). The broker's Start runs that command itself, so
  its escalation rule (SIGTERM, then SIGKILL, only for the very process it spawned) applies
  only to a process Orvlet started. A user's own llama.cpp is never enrolled by this action.
  Only one of the two Starts can bind port 8080; the second fails without signalling the first.

## Build folder, progress and logs

- The build runs under the canonical `<data>/engines/<engine>` path. Main refuses linked
  installation ancestors and records the exact exclusively created attempt directory.
- While an install runs, the engine row lists every planned step in order with done / running /
  waiting marks (`operation.steps`), so configure, build and the two checks are visible, not only
  the step counter. The preview dialog is a column that scrolls its body (all steps reachable) and
  wraps long paths (tool paths, install folder, commit, source) instead of cutting them off.
- Every redacted output line of an install's build steps, with a `== n/m <step>: <command>` header
  per step and the failure sentence, is written to `<engine folder>/last-install.log` (mode 0600,
  at most 8 MiB, replaced by the next build). A failure shows the plain sentence, the last 20 output
  lines (open, not collapsed), **Copy log** (the sentence and those lines to the clipboard) and
  **Show full log**, which asks Main by engine id (`ManagedEnginesOpenLog`) to open that file with
  `shell.openPath`; the renderer never sends a path.

## Failure semantics

- Missing tools, insufficient free space (less than the estimate plus 2 GB), Work offline, a
  fetch failure, a SHA mismatch, a build failure, a failed Metal check or a cancel each end the
  operation with one plain English sentence and the last output lines (credentials in URLs are
  hidden). There is no automatic retry.
- Quit cancels a running operation and stops the owned engine. If Main was killed mid-build,
  the unclaimed attempt is preserved. A later explicit install can allocate a fresh directory.
- A committed build with a leftover marker is reported as pending finalization. Explicit
  maintenance verifies the recorded builds before removing the marker. Startup only reads state.

## Non-goals

- No automatic downloads or updates. Reviewed release-artifact recipes use the publisher’s
  available digest and retain their provenance.
- Managed recipes never change or remove an engine Orvlet did not install. Explicit external-owner updates are separately specified in `managed-engine-update-checks-row-3249.md`; external removal and adoption remain unavailable.
- ComfyUI custom nodes, model downloads and workflow management.

## Verification

- `tests/managed-engine-installs-row1631.test.ts`: against a local bare git repository fixture
  (no network) and scripted `cmake`/`llama-server` executables: preview, install, SHA mismatch
  refusal, update keeps the previous build, rollback swaps, update to `previous` swaps without
  fetch, cancel removes the incomplete build, start/stop on a free port, refusal when the port is
  taken, an unrelated "user" `llama-server` file unchanged (hash and mtime), damaged record kept,
  ComfyUI recipe through the same machinery with a scripted `python3`, and a SIGKILLed "Main"
  process leaving no engine behind (parent-death watchdog).
- `packages/ui/test/managedEngines-row-1631.test.tsx`: the group, preview dialog, install,
  update, rollback, start and enroll against a scripted `IPlatformService.managedEngines`.
- Real Mac acceptance (row gate): llama.cpp installed at a shown pinned commit, built for Metal,
  started, a chat completion served through the llama.cpp provider path, updated to the newer
  pin with the old build kept, rolled back, and the user's Homebrew `llama-server` unchanged.
  Receipts: `docs/parity-workstreams/receipts/1631-managed-engines-20261020/`.

## Fitted GGUF context and per-file downloads (row 2457)

- Start reads the chosen GGUF's header (`managedEngines/ggufContextFit.ts`): architecture, trained
  context, block/head counts and key/value lengths. `fitContextToMemoryBudget` fits the context to
  80% of physical memory after the weights and engine overhead, in 512-token steps, and refuses a
  model whose weights alone do not fit with a plain reason instead of starting llama.cpp and
  failing. The start command carries `--ctx-size <n>`; a header that cannot be read keeps the
  checkpoint's own window.
- Model library → Browse → Details lists the repository's selectable files for both MLX and GGUF
  (a GGUF variant's split files are required; its small side files, the card and the projector are
  optional, and a second `.gguf` is another model, not a companion). The request's `files` array
  carries the exact Hub paths. The engine intersects them with the repository, refuses an unknown
  path, keeps a GGUF variant's required files and its chosen `mmproj` projector, and downloads only
  the picked MLX files. The vision projector checkbox remains the shortcut for the variant's
  `mmproj*.gguf`.

### Broker availability publication ordering

Manager state changes invalidate in-flight broker command-availability projections. A superseded
status computation must retry against current state, and superseded broadcasts must never reach
the renderer. Coalesced publications use the latest generation when their timer starts.
