# First-run onboarding and tips

## Goal

The first time a project is open in Orvlet, a **Welcome to Orvlet** dialog greets the user once
and offers to import from other agents. It never asks for an account, never
contacts a network service and never runs anything without a click.

## Behavior

- **When it appears.** When a window has a project open and the app setting
  `settingsSyncFirstRunPromptHandled` is not `true`, the dialog (`OnboardingDialog`, mounted once
  in `Root.tsx`) opens on the welcome card. This happens whether or not other agents' data was
  found: the welcome card itself is useful (continue, import). Before 2026-09-29 an empty
  first-run detection silently marked the prompt handled, so the dialog never appeared; profiles
  that already have the flag keep it and are not shown the dialog again.
- **Welcome card.** The single-card welcome of the new layout (`WelcomeCard`,
  `specs/ui-redesign.md` P1-1; the classic welcome page with its tips list was retired with the
  classic layout, P6-3; calm retune 2026-12-13): the Orvlet icon (no drop shadow), the title
  "Welcome to Orvlet", the privacy sentence, one primary button **Get started** (opens the Your Mac
  first-model step, P1-2, whose **Skip for now** closes the dialog), and a closed **More options**
  disclosure. Opening the disclosure shows four quiet rows: **Set up agents and projects** (opens
  the row 3197 welcome wizard, below), **Bring in chats from other agents** (opens the import
  wizard: sessions, conversations, skills, MCP servers, commands and `AGENTS.md`), **Tailor Orvlet
  to how I work** (row 3023, below) and **Use an API key** (opens the runtime page defaulted to the
  cloud/custom provider route). A footnote says training tools can be added later in Models; it is
  omitted in hosts without local training (`platform.trainAndExport` absent). The card no longer
  offers the row 2432 setup-profile choice: the Train tab's Install profile card is its only home,
  and showing or leaving the card writes no setting. The **Conversations** step
  (row 1623, `specs/conversation-import-wizard.md`, sixth slice) hosts the conversation import
  wizard opened on Codex, with Claude Code, Pi and legacy ZCode selectable; it imports only on its
  own explicit confirmation, never from the final Migration step.
- **Reopen.** `/welcome` (or the command palette's **Open the welcome wizard again**) requests
  the welcome wizard directly at any time. Closing the dialog by any route skips without
  importing.
- **Reopen the first-model card.** `requestOnboardingDialog("model")` opens the dialog directly on
  the Your Mac first-model step, also after first run was marked handled, so a user who skipped it
  can come back to the card (first-run stream rank 6). `OnboardingDialogEntry`
  (`welcomeSlashCommand.ts`) and the store union both carry `"model"`.
- **Once.** Closing the dialog by any means (Skip for now on the Your Mac step, the close button, Escape, a click
  outside on any page except the welcome card, or Finish after a migration) sets
  `settingsSyncFirstRunPromptHandled: true` through the settings service (`markFirstRunPromptHandled`).
  A click outside the dialog while it shows the **welcome card** is ignored (Radix
  `onInteractOutside` is prevented for that view only): a stray click must not end first run before
  the user has read the card. Escape and the close button still close it and record the flag. A close during a running migration asks first,
  as before. The flag is global to the installation, so another project or window does not show it
  again. A failure to read the flag opens the dialog with the error, as before.
- **Later.** Settings → Data & storage → **Import from other agents…** (**Import…**) reopens the
  wizard at any time.
- **Owner.** The renderer hook `useSettingsSync` owns the dialog's open state; the setting lives in
  the Local Host's settings service. Nothing is written except the flag and what the user imports.

## Runtime and first local model (row 2377)

- The **runtime** page of the same dialog (`view: "runtime"`) opens from the welcome card's
  **Use an API key** row (under **More options**) and from the Your Mac step's **Use a cloud model**, defaulting to
  **Cloud or custom provider** (`"other"`) so cloud/API-key users are never dropped onto a local
  engine default. `requestOnboardingDialog("runtime")` defaults to **Orvlet Engine**
  (`"engine"`). The dialog still closes and records
  `settingsSyncFirstRunPromptHandled` by any close or handoff route; nothing is gated, so chat is
  never blocked.
- **Runtime page.** The user chooses **Orvlet Engine** (built-in local runtime, downloads models
  on demand), **Ollama** (an Ollama server the user already runs or starts from Models → Local
  models) or **Cloud or custom provider** (cloud provider with API key or custom endpoint,
  configured in Models → Model settings). Choosing does not change settings or start anything.
  When **Cloud or custom provider** is selected, an actionable **Open Model settings** button closes
  onboarding cleanly (recording first-run completion) and navigates directly to **Models → Model
  settings** (`modelProvider`). When **Ollama** is selected and continued, an actionable **Open
  Local models** button closes onboarding cleanly and navigates directly to **Models → Local
  models** (`localModels`).
- **Model page (first-run stream rank 24).** For the Orvlet Engine the page shows the same
  memory-fitted first-model card as first run (`FirstModelStep`: one recommendation sized for this
  Mac's memory and free disk, Ready now on this Mac, honest download feedback, the close question),
  not the oversized trio. Its **Use a cloud model** returns to the runtime page with **Cloud or
  custom provider** selected. Below it, the Fast, Deep and Comparison builds (`planModelTrio`,
  `specs/model-trio.md`) sit in an **Advanced: Fast, Deep and Comparison models** disclosure that is
  shown only when at least one role fits this Mac's memory (read locally through
  `providerSettingsService.getLocalMachineMemory`). A role this Mac cannot run is left out instead
  of shown disabled (`onboardingAdvancedTrioRows`). Each row shows the repository, the approximate
  size and the licence listed in `model-trio.ts` ("about 21 GB · Listed licence: Apache-2.0"; the
  download's own licence gate shows the licence the engine resolves) and its state (on this Mac,
  downloading) or a **Download** button. A trio download starts only from that click, through
  `providerSettingsService.startOrvletEngineDownload`; progress is in Models → Model library →
  Downloads. Models → Model library's **Fast, deep and comparison models** card
  (`ModelTrioCard`) is unchanged: it is the explicit place for the trio and explains why a role does
  not fit.
- **Post-download handoff (`FirstModelCard` / `useFirstModelSetup`).** `useFirstModelSetup` checks
  `providerSettingsService.getOrvletEngineState()` alongside local machine memory so **Get it** is
  offered only when the built-in Orvlet Engine is available in the current host/build. When the
  engine is unavailable, `FirstModelCard` hides **Get it**, states plainly that built-in engine
  downloads are unavailable in this build, and promotes **Use a cloud model** as the primary action.
  When available, downloads start only from an explicit click on **Get it**. Once a first local
  model finishes downloading, Orvlet ensures an enabled Orvlet Engine provider and model entry exist
  (`ensureOrvletEngineProviderModelReady`) and queues a workspace-scoped composer handoff
  (`requestComposerModelHandoff`, `packages/ui/src/lib/composerModelHandoff.ts`) so the composer is
  immediately ready with the downloaded model upon completion or when clicking **Start** (which
  closes onboarding and records `settingsSyncFirstRunPromptHandled`). Local desktop hosts (both
  Electron and native `OrvletMac`) enable local Claude session import in the migration wizard.
- **Machine read and free disk (first-run stream rank 13).** `useFirstModelSetup` keeps the
  `freeDiskBytes` that `getLocalMachineMemory` returns and passes it to `recommendFirstModel`, so a
  build that does not fit the free space on the home volume is not offered and the card shows the
  existing "There is not enough free disk space…" sentence with no **Get it**. The read is tracked
  as pending, ok or failed (`machineStatus`). While it is pending the card shows "Checking this
  Mac…" and only **Skip for now**: no **Get it** and no cloud button, and never the "could not
  read" sentence. That sentence appears only after the read was rejected. The machine line shows
  free disk space beside memory when the read reports it ("…, 17.2 GB of memory, 120.4 GB free on
  disk").
- **Ready now on this Mac (`FirstModelCard`, first-run stream rank 5).** Only after the user presses
  **Continue** (or reopens the Your Mac step) does `useFirstModelSetup` look for models that are
  already here, and only for the local Host: a remote workspace never runs this check and never
  lists the local Host's models, because a local provider cannot answer for a remote workspace.
  The check lists installed Orvlet Engine chat models (`listOrvletEngineModels(true)`) and probes
  the loopback runtime ports once (`providerSettingsService.listLocalRuntimes()`, the same probe as
  Models → Local models), keeping chat models of **Ollama**, **LM Studio** and **Apple Foundation
  Models**. The Apple Foundation Models row appears only when its loopback helper
  (`127.0.0.1:18090`, the `apple-foundation-models` candidate of the probe) answered with a model;
  there is no other status source. A runtime that answered but needs an API key is not listed.
  While **Work offline** is on, the loopback probe is skipped (the coordinator's rule for this
  card; loopback itself stays reachable, `specs/offline-mode.md`), so only installed engine models
  are listed. The list appears above the download offer; with nothing found only the download
  offer shows. Each row has **Use this**. Nothing is selected without that click. The click
  **adds or enables a local provider entry and its model** in model settings (a settings write,
  through `ensureOrvletEngineProviderModelReady` for an engine model or
  `ensureLocalRuntimeProviderModelReady` for a runtime model, both in
  `packages/ui/src/lib/localModelHandoff.ts`), then queues the workspace-scoped composer handoff
  (`requestComposerModelHandoff`) and closes the dialog, which records
  `settingsSyncFirstRunPromptHandled`. A failure shows its own message and keeps the card open.
  Nothing is downloaded and no model is loaded by this click.
- **Honest download feedback (first-run stream rank 14).** While the first model downloads, the
  card's progress line comes from the engine's download record: percent, received and total size,
  and the rate (`bytesPerSecond`). The record has no time-left field, so the card computes time
  left from the rate and shows it only while the rate is above zero. The `verifying` phase reads
  "Checking the download…". A failed record shows a plain lead-in ("The download failed.") followed
  by the engine's own `error` text, capped at 600 characters and wrapped in a scrolling block (the
  record allows 8,192). A `paused` record gets its own state: the bar stays, the line reads
  "Paused at N%", and **Resume** calls the existing `controlOrvletEngineDownload("resume", id)`
  operation of the provider settings service, beside **Cancel**; a message queued during the
  download keeps waiting while paused. The card keeps reading the record while paused, so a resume
  from Models → Model library → Downloads shows here too. A record missing from `listOrvletEngineDownloads` for 5
  polls in a row is treated as failed with a message saying the download is no longer listed and
  may have been removed in Models → Model library → Downloads. A refusal because **Work offline** is on (the
  engine refuses starting and resuming downloads, and pauses running ones,
  `specs/offline-mode.md`) is shown as a sentence naming the switch: Settings → Privacy & network →
  Work offline, or the app menu's **Work Offline** item.
- **Size choice and source line (first-run stream rank 37).** When `recommendFirstModel` returns
  alternatives (other catalog builds that also fit this Mac), the card lists the recommendation and
  the alternatives as a short radio list (name, size, and "Recommended" or the build's note); the
  recommendation is selected by default and **Get it** starts the selected entry
  (`setup.start(entry)`; the hook accepts only the recommendation or one of its alternatives). One
  line under it names the source, licence and download size before any download starts: "Source:
  Qwen/Qwen3-4B by Qwen, converted by mlx-community · Licence: Apache-2.0 (from the model card, read
  2026-12-12) · 2.4 GB download". `FirstModelEntry` carries `publisher` and `baseModel` (the base
  model, from the conversion repository's `base_model`) and `license`; the catalog builds are
  `mlx-community` conversions, so the line names both the base-model publisher and the converter.
  The catalog licence is a fallback, read from the Hugging Face model cards of both repositories on
  `FIRST_MODEL_CATALOG_LICENSE_READ_AT` (2026-12-12) and labelled with that date; once the engine's
  download record arrives, its resolved `license` replaces it ("(from the Orvlet Engine)"). No model
  details are fetched to show the line, so nothing contacts the network before **Get it**. The
  engine's licence gate (`acceptLicense`) is unchanged.
- **Closing during the first-model download (first-run stream rank 15).** The Your Mac card
  reports to the dialog whether a download is starting, running or paused, and any queued message
  plus unsent text. A close request (close button, Escape, a click outside) on the Your Mac step
  during a download does not close at once, like a close during a running migration: the dialog
  shows a three-choice question — **Keep downloading** (closes; the engine keeps downloading and
  the download stays in Models → Model library → Downloads), **Cancel download** (cancels through
  `controlOrvletEngineDownload("cancel", id)`, then closes) and **Stay here** (back to the card; a
  second Escape while the question shows also means stay). Every close of the dialog from the Your
  Mac step, including **Continue in background**, returns the queued message and unsent text to the
  composer as a new-task draft through `requestStartSuggestedTask({ submit: false })` (prefill
  only, never sent); without a workspace there is no composer to receive it. While a download is
  running or paused, **Skip for now** reads **Continue in background**. Each close still records
  `settingsSyncFirstRunPromptHandled`. The question is cleared whenever the dialog closes, however
  it closed (for example the card closing itself when a queued message runs), so it never comes
  back over a card with no download.
- **Leaving the card keeps the message.** **Use a cloud model** is hidden while a download is
  running or paused (**Continue in background** and the close question cover leaving then). Every
  other way off the card returns the queued message and unsent text to the composer first, the same
  way as a close: **Use a cloud model**, **Use this** on a Ready now row, **Start** once the model is
  ready, and **Back** from the runtime view's engine page (which unmounts the card).
- **Wording.** The card, the close question, the download and source lines and the engine page's
  Advanced disclosure read their English text from the first-run locale module
  (`packages/ui/src/i18n/locales/en-US-first-run.ts`, `firstRun.*` keys); components use the window's
  intl and the pure helpers read the same messages (`onboarding/firstRunText.ts`).
- **Reopen.** Models → Model library → **Set up a local model…** (`ReopenModelSetupCard`) calls
  `requestOnboardingDialog("model")`, which opens the dialog directly on the memory-fitted Your Mac
  card at any time (first-run stream rank 24; it used to open the runtime page and its trio).
- Pure helpers (`packages/ui/src/onboarding/onboardingRuntime.ts`) hold the runtime choices and the
  model rows; `packages/ui/test/onboardingRuntime.test.ts` and
  `packages/ui/test/onboardingFirstRun.test.ts` cover them.

## Adaptive setup (row 3023)

The welcome card offers **Tailor Orvlet to how I work** (under **More options**), which opens one more step (`AdaptiveSetupStep`, view `tailored`) before the model step.

- **Sources the user allows** (all unticked at first): the project's shape (root entry names plus the dependency names in
  `package.json`, `pyproject.toml` or `requirements.txt`), this Mac and its installed models (chip, memory, the engine's enabled
  models, the first-model recommendation), and other agents and editors (only whether `~/.claude`, `~/.codex`, `~/.cursor`,
  `~/.vscode` exist). A source that is not ticked is not read and contributes no fact.
- **Inference** is pure (`onboardingInference.ts`): the work kind (machine learning research or web development) from the
  allowed signals, then a proposed assistant name and persona, default tools and permissions, workspace defaults and a suggested
  model (an installed engine model first, else the first-model recommendation). Anything it cannot infer becomes a follow-up
  question (work kind, model), asked only then; an answer becomes a fact with source "your answer".
- **Visible and editable:** every fact shows its source and evidence, is an editable field and has **Clear**. **Save this
  setup** writes the `onboardingProfile` app setting (facts as edited, cleared facts omitted, `declinedSources`); it is local
  only, and nothing is uploaded or sent to a model. The saved profile is a record of the choices; it does not change approvals
  or download anything by itself.
- Tests: `packages/ui/test/onboardingInference.row3023.test.ts`; real app:
  `tests/fixtures/adaptive-setup-prompt-fit-real-app.rows3023-3081.mjs`.

## Welcome wizard: agent check and project import (row 3197)

The welcome card's **Set up agents and projects**, and `/welcome`, open a two-step wizard in the
same dialog (`WelcomeWizard`). It is skippable at any point: **Skip for now** or the close button
records `settingsSyncFirstRunPromptHandled` and imports nothing.

- **One Host.** Readiness, project discovery/import and the terminal action all use the open
  workspace's own service accessor (`useWorkspaceServicesResolution`), so a remote workspace reads
  the remote Host's agent catalog and histories and opens its terminal there. A remote workspace
  whose connection is not ready shows an explicit explanation and starts nothing on the local Host
  in its place.

### Agent readiness and the prefilled terminal

- **Agents.** Claude Code, Codex and Pi are checked through the existing terminal-agent catalog
  (`IAgentLauncherService.listTerminalAgents`, the same source as Settings → Coding agents →
  Run in a terminal). Readiness is exactly what Orvlet can verify without reading an agent's
  credentials: whether the exact command the terminal will use resolves on this Host. Orvlet
  never reads an agent's credential file and never claims a sign-in it cannot see.
- **Commands.** A missing agent gets its exact install command (`npm install -g
  @anthropic-ai/claude-code`, `npm install -g @openai/codex`, or `npm install -g
  @earendil-works/pi-coding-agent`); an installed agent gets the agent's own sign-in/launch entry
  (`claude`, `codex login` or `pi`). The catalog's install and login hints are shown beside them.
- **Terminal.** **Open terminal** opens a workspace terminal whose prompt is prefilled with that
  command (`initialInput` in the existing terminal side pane). The command is written to the PTY
  without a newline; Orvlet never executes it. The user presses Enter. A request with no workspace
  shell handling says so instead of pretending it opened.

### Project discovery (read-only)

- **Roots (Host-chosen, never renderer-supplied).** Claude Code: `~/.claude/projects` (the
  existing conversation-import root). Codex: `$CODEX_HOME/sessions` and
  `$CODEX_HOME/archived_sessions` when `$CODEX_HOME` is absolute, else `~/.codex/...`. Pi:
  `<PI_CODING_AGENT_DIR or ~/.pi/agent>/sessions` (`specs/other-agent-usage.md`). Missing roots
  are reported and the other sources still resolve.
- **Bounded read.** The session list is stat-only, like the existing conversation discovery. To
  recover the recorded working directory the Host reads only the first 64 KiB of at most the
  1,000 newest session files per source; older sessions are counted as not examined. An examined
  session whose head has no `cwd`, or whose recorded folder no longer exists, is counted as
  unassigned. Neither group is listed or imported. Nothing is written.
- **Project rows.** Sessions group by their recorded absolute `cwd`. A project row carries its
  name, path, git marker, newest session time, session count and per-source counts. Git
  repositories (including worktrees whose `.git` is a file) are listed first, then newest
  activity, then name. The **30-day default selection** marks only projects whose newest session
  file changed within 30 days; older projects are listed but not selected, and the user can change
  every checkbox. The step states how many sessions were scanned, not examined, and could not be
  assigned.

### Bounded import

- **Selection.** The renderer sends only the selected discovered project paths (at most 50). The
  Host re-discovers them, so a path that disappeared is reported as unavailable rather than
  imported to a guess.
- **Per-project bound.** At most the 200 newest sessions of each selected project are imported;
  the rest are reported as not imported. One source session is at most one task across the
  welcome wizard, the conversation import wizard and the onboarding Sessions step (the shared
  conversation-import ledger; a deleted task's session may import again).
- **Whole-import bound and cancel.** One click imports at most 200 sessions across all selected
  projects (`WELCOME_WIZARD_MAX_TOTAL_SESSIONS`), each project contributing its newest sessions
  first; sessions beyond that budget are reported as not imported, so 50 projects can never start
  10,000 imports. While importing, the skip action becomes **Cancel import** and calls
  `cancelWelcomeProjectImport` with the request's `importId`; the Host stops between sessions,
  keeps tasks already imported, and returns `canceled: true`. Closing the dialog by its X or
  Escape also cancels through the same id, so a closed dialog never leaves an unobserved import
  running.
- **200-message cap.** Each conversation is capped at 200 user and assistant messages before it
  is handed to the existing task-bundle import owner. Inert tool entries before the 200th message
  travel with it; everything after the cap is dropped and the result says the conversation was
  truncated. The cap is hard: no conversation imports more than 200 messages.
- **Reuse.** Staging is the existing `stageClaudeCodeSessionFiles` planner (whole-file refusals,
  byte-identity check, deterministic dedupe keys) and persistence is the existing
  `importTaskBundle` owner; the welcome wizard adds no second import path. Nothing is imported
  until **Import selected** is pressed; discovery and the agent check never import.

### Honest limits

- Sign-in state is not verified; only the installed command is. The sign-in command is offered,
  not run.
- Compressed Codex `.jsonl.zst` rollouts are discovered for import but their head cannot be read
  for `cwd`, so they are unassigned for project discovery.
- Sessions older than the 1,000 newest of their source are not examined for project discovery;
  they are not silently imported.

### Verification

- `packages/services/test/welcomeWizard.row3197.test.ts` (synthetic agent homes only): discovery
  groups by recorded `cwd`, lists a git repository first, reports missing roots, defaults only
  recent projects; import caps a 250-message conversation at 200 messages, leaves source bytes
  identical, turns Pi tool calls into inert entries, and a second import creates zero tasks. It
  also proves the newest 200-session whole-import bound across two projects (240 sessions: 200
  start, 40 are reported truncated) and that `cancelImport` stops an in-flight two-session import
  after the session already in progress.
- `packages/services/test/welcomeWizardAdapter.row3197.test.ts`: the real task-service adapter
  over Host-chosen synthetic roots discovers one project from Claude Code, Codex and Pi, imports
  it through the existing task-bundle owner, and creates imported-history tasks with the
  200-message cap.
- `packages/ui/test/welcomeWizard.row3197.test.tsx`: installed/missing readiness rows and their
  exact sign-in/install commands, terminal request payload, 30-day default selection, import
  summary with the truncation note, Skip calling close, Cancel import calling the Host with the
  same import id while the import is unresolved, unmounting (dialog X/Escape) doing the same, and
  the whole-import session-bound notice.
- `packages/ui/test/welcomeTerminalPrefill.row3197.test.tsx`: the real TerminalSession prefill
  write boundary sends `claude` with no newline/CR exactly once, refuses a command containing a
  line break without writing it, and clears the tab's stored `initialInput` so a recreated shell
  types nothing.
- `packages/ui/test/onboardingFirstRun.test.ts`: the first-run card's **Set up agents and
  projects** click opens the wizard; the real `/welcome` command definition then reopens it after
  Close, which records the once-only flag without importing. A remote-workspace case registers a
  remote Host and proves readiness and discovery call that Host, never the local base Host.
- `packages/ui/test/conversationImportWizard.test.tsx` proves Pi is selectable in the general
  import wizard and that discovery/stage receive `source: "pi"`.

## Test fixtures

Acceptance fixtures that launch the desktop app with a fresh profile write
`settingsSyncFirstRunPromptHandled: true` into their `setting.json`, so the welcome dialog does not
cover the controls they test.

## Verification

- `packages/ui/test/onboardingFirstRun.test.ts` (JSDOM, the real `OnboardingDialog` with the real
  `useSettingsSync`, and the real settings and settings-sync services writing `setting.json` in a
  temporary home folder): on a fresh profile the
  welcome card appears with the privacy sentence and no classic tips list, **Get started** opens the
  Your Mac step and **Skip for now** closes it and
  records the flag, and a second mount with the flag set shows nothing; **More options** → **Bring in chats from other agents** opens
  the wizard, whose Conversations step shows the conversation import wizard; closing with the
  close button also records the flag.
- `tests/fixtures/welcome-card-real-app.rowP11.mjs` (real source Electron app, isolated profile):
  the welcome card appears for the first project with the privacy sentence, Escape and
  Get started → Skip for now each record `settingsSyncFirstRunPromptHandled: true`, and a profile
  with the flag never sees the card again.
