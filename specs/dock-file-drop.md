# Open files with Orvlet (Finder, Dock, other apps, Services)

## Goal

Any file opened with Orvlet (Finder **Open With**, a drop on the Dock icon, `open -a Orvlet file`
from another app or a script, or Services ▸ **Send Files to Orvlet**) starts a new task with that file
attached; a folder opens as a project. Selected text in any app can be sent with Services ▸ **Send
Text to Orvlet**. Reference: Claude's "open files with the app" and its Services entry. Nothing is
sent to a model until the user writes a prompt and sends it.

## Packaging

- The packaged `Info.plist` declares three extra document types, added in `afterPack` before signing
  (`packages/desktop/scripts/document-types.mjs`, because electron-builder's `fileAssociations`
  cannot express content types). All use role Viewer and rank **Alternate**, so Orvlet never
  replaces the default app another installed app holds for a type. The `.mcpb`/`.dxt` associations
  are unchanged.
  **Fallback default.** Launch Services cannot list an app in Open With without also making it
  eligible as the fallback default: rank `None` (or role `None`) removes Orvlet from the Open With
  list as well (measured on macOS 27 with probe bundles; row 762 receipt). So when *no other
  installed app* claims a type that Orvlet lists (on the owner's Mac in October 2026, for example
  `.parquet`, `.gguf`, `.safetensors`, `.sqlite`, `.jsonl`, `.woff2`, `.rar`, `.kt`, `.mkv`),
  double-clicking such a file opens Orvlet instead of macOS's "no application" dialog. That only
  attaches the file to a new, unsent task draft; nothing is sent to a model. Installing any app that
  claims the type, or choosing another app in Get Info ▸ Open with ▸ Change All…, takes the
  double-click back. Where the only other claimant is an app outside the Applications folders
  (measured: `.wasm`, claimed without a rank by a development build of another editor inside a
  repository folder), Launch Services may also pick Orvlet once Orvlet has been launched. The Launch
  Services check reports both cases and fails when Orvlet becomes the default although an
  installed app (`/Applications`, `/System/Applications`, CoreServices, `~/Applications`) lists the
  type; other Orvlet builds (a Preview or archived copy) do not count as other apps.
  1. "Any file or folder": `public.item` and `public.folder`. Launch Services treats `public.item`,
     `public.data` and `public.content` as *wildcard* claims. A wildcard claim makes the Dock icon
     accept a drop of any file or folder and lets **Open With ▸ Other…** pick Orvlet, but Launch
     Services leaves wildcard claims out of the Open With list for files (observed on macOS 27 for
     the installed 2026.10.11 build: listed for a folder, absent for `.txt`, `.pdf`, `.png`,
     `.json`, `.py`; row 762 receipt). `public.folder` (not a wildcard) lists Orvlet for folders.
     The entry deliberately claims `public.item`, not `public.data`: once the app has been launched,
     Launch Services lists an app that claims `public.data` for every file typed exactly
     `public.data`, which is every name without an extension, including secret-bearing dotfiles such
     as `.env`, `.netrc` and `.npmrc` (row 762 verifier round g1). A `public.item` claim accepts the
     same drops without listing them. It also lets the Dock accept a dropped package (an `.app` or
     `.bundle`); like any directory opened with Orvlet it opens as a project folder.
     Older plists whose entry of this name still claims `public.data` lose that claim.
  2. "Documents": explicit, non-wildcard content families so that Finder's **Open With** list names
     Orvlet for ordinary files: `public.text` (plain text, source code, JSON, YAML, CSV, HTML,
     Markdown, RTF), `public.image`, `public.audiovisual-content` (audio and video), `com.adobe.pdf`,
     `public.composite-content`, `public.spreadsheet`, `public.presentation`,
     `org.openxmlformats.wordprocessingml.document`, `com.microsoft.word.doc`, `public.archive`,
     `public.message`, `public.contact`, `public.calendar-event`, `public.font` (TrueType, OpenType,
     WOFF) and `public.3d-content` (USDZ, glTF, STL, OBJ).
  3. "Data, notebook and model files": an extension claim (`CFBundleTypeExtensions`, no
     `LSItemContentTypes`, because Launch Services ignores extensions on an entry that names content
     types). macOS gives many developer and data formats no declared type, or one that conforms only
     to `public.data`; Launch Services then types a file by a *dynamic* identifier
     (`dyn.ah62d4rv4ge…`) that no content-type claim can name, but it matches an extension claim. The
     list covers notebooks and data (`ipynb`, `jsonl`, `sqlite`, `sqlite3`, `db`, `duckdb`,
     `parquet`, `arrow`, `feather`, `avro`, `orc`, `npy`, `npz`, `pickle`, `h5`, `hdf5`, `nc`),
     model weights (`safetensors`, `gguf`, `onnx`, `pt`, `pth`, `ckpt`, `tflite`, `mlmodel`),
     `wasm`, text formats macOS leaves untyped (`graphql`, `gql`, `prisma`, `hcl`, `tf`, `lock`,
     `dockerfile`, `mdx`, `rst`, `tex`, `bib`, `org`, `mermaid`, `mmd`, `puml`, `gv`, `har`, `kml`),
     CAD/diagram files (`step`, `stp`, `3mf`, `dxf`, `drawio`, `excalidraw`, `vsdx`), and common
     formats macOS 27 types only dynamically or outside the families above: archives (`rar`, `zst`),
     source code (`kt`, `kts`, `scala`, `clj`, `hs`, `ml`, `erl`, `exs`, `jl`, `nim`, `sol`, `astro`,
     `cjs`, `cts`, `gradle`, `bzl`, `bazel`, `nix`, `fish`, `ps1`, `bat`, `cmd`, `psql`), data and
     configuration (`json5`, `jsonc`, `properties`, `plist`, `rmd`, `qmd`), subtitles (`srt`),
     video (`mkv`) and e-books (`mobi`). An extension claim also matches a file whose extension has a
     declared type outside the families (for example `plist`, `com.apple.property-list`). It never
     contains the wildcard `*` (Launch Services treats it like `public.data`), never executables or
     binary libraries, and never secret-bearing extensions (`env`, `pem`, `p12`, `pfx`, `cer`, `crt`,
     `der`, `key`, `pub`, `csr`, `ppk`, `jks`, `keystore`, `kdbx`, `gpg`, `asc`, `age`, `sig`,
     `ovpn`, `mobileprovision`, `netrc`, `npmrc`).
  **Not listed in Open With** (they still open by a Dock drop, Open With ▸ Other… or `open -a`):
  certificates and keys macOS types as such (`.pem`, `.p12`, `.cer`), `x.env`, every file without
  an extension (typed `public.data`: `.env`, `.netrc`, `.npmrc`, `.gitignore`, `Dockerfile`,
  extensionless binaries), executables, and any extension none of the entries claims (typed
  `dyn.…`, for example an unknown extension). Launch Services types a file by its name only, so a
  secret whose extension macOS maps to an ordinary family is still listed (for example a TLS key
  named `server.key`, which macOS types as a Keynote presentation); listing never sends anything.
  Files macOS types from their name although they have no extension (`Makefile` as
  `public.make-source`, `LICENSE` as plain text) are listed through their family.
  An existing entry with the same name is never duplicated: missing content types or extensions are
  merged into it, a claim this spec forbids (`public.data` exactly, `*`, a secret-bearing
  extension) is removed from it, and an up-to-date plist is left untouched (the step is idempotent).
- Development runs (unpackaged Electron) do not declare the type, so Finder and the Dock do not
  offer them; `open -a <dev app> <file>` and the services still deliver `open-file`.

## Main (owner of the queue)

`packages/desktop/src/main/openedFiles.ts`, `openedFilesQueue.ts`:

1. `app.on("open-file")` (registered before `ready`, so cold starts are covered) prevents the default
   for every path. `.mcpb`/`.dxt` keep the MCP bundle install flow (`specs/mcp-bundles.md`).
2. Other absolute paths are classified asynchronously: a **folder** opens as a project through the
   same path as the Finder folder service (the first window's startup request when no window exists,
   otherwise `handleOpenWorkspacePath` to the front main window); a **file** is queued; anything else
   is ignored with a log line (no path is logged).
3. The queue keeps at most 20 distinct paths (oldest dropped) until a main window takes them. Queuing
   shows and focuses the front main window and sends `orvlet:opened-files-available`; with no window
   and the app ready, it creates the first window, whose renderer takes the queue once its tabs are
   restored.
4. `orvlet:opened-files-take` answers only main windows (Host-owning web contents) and returns the
   queued paths that are still existing regular files; the queue is emptied.

## Renderer

`packages/ui/src/root/useOpenedFilesIntake.ts` (main windows only, after the full tab restore):
takes the paths, starts a new task in the active project (No project when none is open; the usual
temporary-chat confirmation applies), then offers the paths with the window event
`orvlet:add-paths-to-chat` every 100 ms for up to 5 s. Only the **new-task draft composer of that
project** accepts it (`composerAcceptsPaths`: same workspace key and the draft scope), so a composer
of another task that is still mounted cannot take the files. The composer adds them through the
same path as the attachment picker (`addAttachmentLocalPaths`), so attachment limits, remote
workspace handling and previews are unchanged. A task exists only once the draft is sent, so while
the project's new-task draft is still open and unsent, files opened later are added to that same
draft (observed in the packaged app, row 762 receipt). When nothing takes them the window shows "The opened
files could not be attached to a new task."

## Services

`packages/desktop/src/main/desktopSendToOrvletServices.ts`, **opt-in**: Settings → General → **Send
to Orvlet in the Services menu** (`sendToOrvletServices`, off by default). While on, Main installs
two services in `~/Library/Services` at startup (files rewritten only when their content changed;
skipped when Orvlet does not run from an `.app` bundle); turning it off removes them, and a packaged
Orvlet started with it off removes them too. Only services installed by this app bundle (their script
names its path) are removed; a development run never removes services at startup. The existing
**Open in Orvlet** folder service keeps its own behavior.

- **Send Files to Orvlet** (Finder, any `public.item`): `open -a <this Orvlet.app> <files…>`.
- **Send Text to Orvlet** (any app, plain text): writes the selection to
  `$TMPDIR/orvlet-selection.XXXXXX/Selected text.txt` (a private per-user folder made by `mktemp -d`)
  and opens that file with Orvlet. A cold start (the service launches Orvlet) delivers `open-file`
  before the settings are read, so Main waits for the startup read of the Services setting
  (`createSettingLatch`) instead of assuming it is off. Main adopts it (`adoptSelectionFile`) only
  when all of these hold:
  the Services setting is on; the file is exactly
  `<realpath(os.tmpdir())>/orvlet-selection.XXXXXX/Selected text.txt` (the folder's real path is
  directly inside the real temp dir); the folder is a real directory owned by this user with mode
  0700 (as `mktemp -d` makes it); the file is a regular file of this user of at most 1 MiB. Then it
  copies the text into Orvlet's own pasted-text attachments (the same folder and lifetime as pasted
  text), attaches the copy, and deletes that one file and then the folder only if it is empty (never
  recursively). In every other case the opened path is attached as it is and nothing is deleted.

The app path in the scripts is single-quoted for the shell. The services never run a task, never
pass text on a command line to Orvlet and never use a URL.

The same setting also offers the user's saved AI actions for selected text as text-returning
services named "Orvlet: <action name>" (a packaged build installs them; a development run does not).
They send the selection over a private local socket, show the generated result in Orvlet for review
and return it to the calling app only after **Replace selection**
(`specs/selected-text-ai-actions-v153-row-1409.md`).

## Verification

- `tests/open-files-with-orvlet.test.ts`: queue (bundles excluded, relative paths refused, dedupe,
  cap), path classification, the take filter (missing files and folders dropped), the Info.plist
  document types (pure and a real `plutil` round trip on a temporary plist; no wildcard type or `*`
  extension in the listed entries, fonts and dynamically typed data files claimed, secret-bearing
  extensions left out, no entry claiming `public.data` exactly, an older same-named entry merged
  once with forbidden claims removed), the Launch Services check's pass rule (a listed
  secret-bearing sample fails it, and so does the app being the default while an installed app is
  listed), the services installed
  in a temporary HOME (`plutil -lint` valid, rewritten only when changed, skipped without an app
  bundle) and removed when turned off, both service scripts run with `/usr/bin/open` replaced by a
  recorder, the selection file adopted into an attachment with its temp folder deleted, and the renderer's
  retrying attach and composer acceptance rule.
- `tests/fixtures/send-to-orvlet-services-packaged.row839.mjs` (packaged acceptance, macOS, run
  deliberately): a packaged build (`electron-builder --dir`) on a disposable home with
  `--use-mock-keychain`. Settings shows the switch off and nothing installed; turning it on installs
  both workflows for this bundle (`plutil -lint`, `pbs -read_bundle`). macOS reads Services only from
  the real `~/Library/Services`, so the fixture copies exactly those two generated bundles there for
  about a minute and runs `pbs -update`. It refuses to start when either workflow already exists.
  Then, through the Accessibility permission the running process already has (never requested):
  Finder ▸ Services shows **Send Files to Orvlet** for a selected file and delivers it to the
  running packaged app as a new task's attachment; TextEdit ▸ Services shows **Send Text to
  Orvlet** for a selection and delivers it as Orvlet's own copy, with the private temp folder
  deleted. Neither Service changes the general clipboard (its change count, never its contents, is
  compared). Before any `open -a` the fixture requires LaunchServices to list the running packaged
  process for that bundle, so no second Orvlet starts with the real home. Turning the switch off
  removes both workflows and keeps **Open in Orvlet**. The fixture always removes the copies, runs
  `pbs -update` again and compares `~/Library/Services` with its earlier listing.
- Packaged-build checks an agent can run without changing the owner's handlers
  (`scripts/verify-open-with-launch-services.mjs`, row 762 receipt): Launch Services'
  `URLsForApplicationsToOpenURL` (the list Finder's Open With submenu shows) names the packaged app
  for sample files and a folder (text, source, media, office, archive, contact and calendar files,
  fonts, 3D files and dynamically typed data, notebook and model files such as `.sqlite`, `.ipynb`,
  `.parquet` and `.gguf`, plus `.rar`, `.kt`, `.mkv` and `.plist`), `LSCanURLAcceptURL` (the
  Dock's drop test) accepts them and also accepts the wildcard-only limit samples (unknown
  extension, extensionless binary, `Dockerfile`), the secret-bearing samples (`.env`, `.netrc`,
  `x.env`, `.pem`, `.p12`) are accepted by the Dock but **not** listed in Open With, and the
  effective default app (`URLForApplicationToOpenURL`, what a double-click opens) is the packaged
  app never while an installed app lists the sample (fallback defaults, and defaults over apps outside
  the Applications folders, are reported), and a real
  `open -a <app> <file>` (the same `odoc` Apple Event Finder and the Dock send) delivered to the
  packaged app in an isolated profile starts a new task with the file attached, including a
  notebook and a font.
- Owner check (packaged build installed in /Applications, the owner's real profile): Finder Open
  With lists Orvlet for a PDF and a folder; dropping a file on the Dock icon starts a new task with
  it attached; Services ▸ Send Files / Send Text to Orvlet appear and deliver, including a cold
  start (Orvlet not running), which the fixture does not do because it would start Orvlet with the
  real home.
