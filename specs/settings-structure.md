# Settings structure

The Settings window groups preferences into short, focused sections in the style of macOS System
Settings. Reorganizing sections never changes what a setting does or where it is stored: every
existing preference keeps its stored key, default and side effects (toasts, restart hints,
`syncAppSettings`). Only its location in the navigation changes.

## Navigation map

Section ids are the values of `SettingsSectionId` in `packages/ui/src/lib/settingsNavigation.ts`;
the visible map lives in `packages/ui/src/settings/settingsPageConfig.ts`.

### Sidebar groups

The sidebar shows seven short groups, in this order (a group whose sections are all hidden on the
current platform is not shown):

| Group | Sections, in order |
| --- | --- |
| Basics | General, Appearance, Personalization, Keyboard Shortcuts, Voice, Privacy & network |
| Workspace | Terminal, Workspace dependencies, Git, Project folders, Files folder, Environments |
| Models | Model settings, Local models, Model library, Weight space, Engine API, Evaluations, Compare models, Decision playground, Media |
| Agent capabilities | Memory, Bot, Knowledge, Code map, Repository wiki, Insights, Share my setup, Instructions & rules, Subagents, Agent behavior, Coding agents, Automations, Command sandbox, Audit log, Experimental |
| Tools | Browser Use, Web search, Computer Use, Plugins, MCP Servers, Connectors, MCP Apps, Skills, Commands, Hooks, Extensions, App CLI |
| Connections | Remote control, Messaging channels, Sidecars |
| Data | Data & storage, Import & migration, Workspace file search, Usage stats, Diagnostics, What's new |

The tables below describe each section's contents. They keep the earlier Basics / Agent
capabilities / Data headings for reference; the sidebar group of a section is the one listed above.
"After X" placement notes in the tables refer to the order within a sidebar group.

### Basics

| Section | id | Contents |
| --- | --- | --- |
| General | `general` | Task notifications and a **Notifications** group (per-event level and sound for Task finished, Approval needed, Question and Error, and **Bounce the Dock icon** on macOS; see `specs/tool-approvals.md`); **Show in menu bar** (macOS) and **Open at login** (desktop, `specs/native-desktop-edges.md`); keep awake while tasks run (desktop); **Send messages with** (Enter or ⌘/Ctrl+Enter, stored as the `composerSend` / `composerInsertNewline` shortcut bindings, `specs/conversation-actions.md`); interaction behavior while a task runs; **Continue without my answer after 5 minutes** (on by default; owner decision 2026-10-20, row 1622); auto-archive and its retention; Detail level; GPU acceleration (desktop); a **Shortcuts and Spotlight** group on desktop (**Show recent tasks in Spotlight**, off by default, and the `orvlet://shortcuts/...` links for the Shortcuts app; `specs/shortcuts-and-spotlight.md`). |
| Appearance | `appearance` | Four sub-tabs so the page never stacks every group at once. **Interface** (default): theme (default System) and interface font size, **Fonts and colors** (**Interface font**, **Code font**, **Accent color**, **Contrast**, **Reduce motion**, transcript width, interactive answers, message time format), **Chat and sidebar** (assistant reply size with Reset, full width composer, compact sidebar rows, show ignored files; `specs/t3-community-requests.md`) and **Color theme**. **Conversation**: show reasoning, show todos, the three tool-grouping switches and the default transcript view. **Code**: code preview (light and dark code themes, line numbers, wrapping, code font size) and the light/dark preview. **Editor**: the **File editor** group (Vim mode, wrap long lines, wrap to indentation, hanging indent, show uncommitted changes, show blame, minimap, language servers, AI completions; `specs/file-editor.md`) and **Language servers** (`specs/lsp.md`). The selected sub-tab is per visit. |
| Personalization | `personalization` | **About you** and **Response style** (Default, Concise, Detailed, Custom) with a preview of what the agent receives; see `specs/personalization.md`. |
| Terminal | `terminal` | Inherit system terminal profile, terminal font, **Keep terminals running after quit** (`terminalKeepRunningAfterQuit`, off by default) with the running count and **End all background terminals** (`specs/persistent-terminals.md`), **Shell integration** (`terminalShellIntegration`, on by default) and **Suggest fixes for failed commands** (`terminalSuggestFixes`, off by default) (`specs/terminal-workbench.md`), and **Fast file search (ripgrep)** (stored as `nativeSearchEnhancementsEnabled`). |
| Workspace dependencies | `workspaceDependencies` | Pinned Node.js and Python runtimes managed by the Host that owns the active workspace. The section shows installed versions and that Host's runtime directory; Install and Reset each require a separate confirmation. A remote Host uses its own data root. See `specs/workspace-dependencies-managed-runtimes-row-1019.md`. |
| Git | `git` | **Worktrees**: **Branch prefix**, **Worktrees folder**, **Fetch before creating** and **Offer to clean up worktrees** with **Unchanged worktrees count as old after** (`specs/worktrees.md`, "Worktree settings"). **Commit and pull request instructions**: two texts and the active project's instruction files with their status (`specs/commit-and-pr-instructions.md`). Stored as `gitWorkflow`. |
| Model providers | `modelProvider` | Each provider card has an **API keys** group once a key is saved (`specs/credential-pools.md`), and **Default models** also has **Cycle list** and **Folder models for <project>** (`specs/scoped-models.md`). Otherwise unchanged, except that no part of the page stays on "Loading" indefinitely: if the provider settings view or the **Default models** read has not answered within 15 s, the page shows an English error with **Retry** (no automatic retry; a late answer still replaces the error), and a missing model-selection service says so instead of loading. |
| Local models | `localModels` | Renders `LocalModelsSection` from `packages/ui/src/settings/LocalModelsSection.tsx`. The page header has **Get a model** (opens Model library) and **Add a cloud provider** (opens Model settings), beside **Refresh**. When no local server answers, the empty state says the built-in Orvlet Engine needs no other server and points to **Get a model**. |
| Engine API | `engineApi` | Desktop only. Read-only endpoint, model/capability catalog and copyable cURL/fetch examples for the already-running engine, with explicit per-epoch key reveal/copy. Opening it never starts the engine. See `specs/engine-api-snippets.md`. |
| Model library | `modelLibrary` | Desktop on macOS only. Renders `ModelLibrarySection` (`packages/ui/src/settings/model-library/`): **Library** (models on this Mac from Orvlet's models folder, the Hugging Face cache, LM Studio and Ollama), **Browse** (explicit Hugging Face or ModelScope search, plus recommendations derived from user-searched results) and **Downloads**; the **Library** tab also holds **Library folders** (ordered read-only roots, `orvletModelLibraryFolders`; see `specs/model-library-folders.md`) and **Models folder** (`orvletModelsDirectory`), and, on embedding rows, **Use for embeddings** (`orvletEmbeddingModel`). Opening it starts the Orvlet Engine. See `specs/orvlet-engine.md`, "Model library, Browse and Downloads" and `specs/model-library-multi-hub.md`. The **Train** tab holds the optional Python add-on, fine-tuning jobs, the adapter library and GGUF export (`specs/train-and-export.md`). A build without the Orvlet Engine says so once, above the tabs (not on the Engine tab). The **Engine** tab shows the power mode read-only (the setting is in Local models) and holds the engine monitor with the log tail (**Follow**, **Request stats**) and **Share on the local network** (off by default; `specs/orvlet-engine-lan-sharing.md`). |
| Media | `media` | Last in Models, after Compare models. Renders `MediaSection` for the active project with **Create**, **Finish** and **Video projects** tabs for explicit media-creation routes and jobs. See `specs/media-creation-jobs.md`, `specs/media-finishing.md` and `specs/video-creation.md`. |
| Browser Use | `browser` | Built-in browser control switch (on by default) with model-capability and approval notes, Chrome sign-in import behind a confirmation, the per-project "Use shared profile in this project" switch, "Use my Chrome" (launch or connect, with the connected indicator and Disconnect), certificate policy and browser data clearing. See `specs/browser-use.md`. |
| Web search | `webSearch` | Search backend (None by default, SearXNG, Brave Search API, Tavily, Exa, Kagi or DuckDuckGo HTML page labelled as scraping), SearXNG URL, API key saved to the credential store (presence only, Save key / Remove key) and **Use provider search when available**. See `specs/web-search.md`. |
| Computer Use | `computerUse` | Desktop only. Renders `ComputerUseSection`: the enable switch (`computerUseEnabled`), live Accessibility and Screen Recording state with **Request** and **Open System Settings**, the allowed-apps list (`computerUseAllowedApps`), the stop shortcut with **Stop now**, and where screenshots go. Non-macOS desktops show "not supported". See `specs/computer-use.md`. |
| Voice | `voice` | Desktop only. Renders `VoiceSection`: dictation language (`voiceLanguage`) with its on-device availability and **Download for on-device use**, **Insert punctuation** (`voiceInsertPunctuation`), **Hold to dictate** (`voiceHoldToDictate`, default off; `specs/voice-hold-to-dictate-row2674.md`), **Transcription** (`voiceDictationEngine`: live on this Mac or the Orvlet Engine after Stop), the microphone (and, before macOS 26, speech recognition) permission with **Request access** and **Open System Settings**, the dictation shortcuts, and **Read aloud voice** (`readAloudEngineVoice`; engine voices are listed only after **Show engine voices**). Non-macOS desktops say "macOS only". See `specs/voice-input.md`. |
| Shortcuts | `shortcuts` | The command table is shown in display groups (App and windows, Tasks and models, Navigation, Composer, Approvals and attention, View and find, Voice; presentation only, `packages/ui/src/settings/shortcutGroups.ts`). Composer-scoped commands carry a Composer badge; search filters within the groups. |
| Advanced | `advanced` | Last in Basics. A flat, searchable page of the expert features (Local API server, Hooks, Sidecars, Audit log, Diagnostics, Experimental, Share setup, Agent defaults, Keyboard shortcuts); each row opens the existing section, which keeps working as before. See `specs/ui-redesign.md` (row P0-3). |
| Privacy & network | `privacy` | On desktop an **Approvals** group with **Require Touch ID for Always allow, sandbox escape and high-risk approvals** (`specs/tool-approvals.md`); **Prompt-injection warnings** (Warn, Ask before continuing or Off; `specs/prompt-injection-warnings.md`); HTTP proxy, no-proxy list, custom certificate; **Keep complete model input/output** with its local disk-use explanation; a read-only **Where model requests go** summary. |
| Remote control | `remoteControl` | Desktop only, after Privacy & network. Renders `RemoteControlSection`: **Allow remote control** (off by default), the network address (local network, Tailscale or this Mac only; never every interface) and port, the certificate fingerprint, **Pair a device** (QR code and one-time code), paired devices with **Revoke**, and recent remote activity. See `specs/remote-control.md`. |
| Messaging channels | `messagingChannels` | Desktop only, after Remote control. Renders `MessagingChannelsSection`: **Add a channel** (Telegram, Slack or Discord with the user's own bot token; saved disabled), and per channel **Enabled** (off by default), the status and last error with **Reconnect**, the default project, **Approve from chat** (off by default), allowed senders with **Remove**, **Add by ID** and **Pair a sender**, ignored senders, **Replace token** (never shows the saved token) and **Remove channel**. See `specs/messaging-channels.md`. |

### Agent capabilities

**App CLI** (`appCli`, after Extensions): generates a CLI wrapper and a skill for a local app
(`specs/app-cli-generation.md`).

**Extensions** (`extensions`, after Hooks): the extensions discovered for the active project with
status, registrations, recent errors, **Enabled** and **Allow tool call interception**. See
`specs/extensions.md`.

Unchanged, plus a **Folder trust** card at the top of **Hooks** for the active project (`specs/tool-approvals.md`, "Folder trust"), plus **Environments** (`environments`, after Hooks): the active local project's `.orvlet/environment.toml` status and issues, review-and-enable, run setup, secret values for referenced credentials and the "Let the agent check UI changes in the browser" preference. See `specs/project-environments.md`.

**Knowledge** (`knowledge`, after Memory): embeddings endpoint, the knowledge collections visible from the active workspace with sources, indexing progress and skipped files, and a test search. See `specs/knowledge-collections.md`.

**Instructions & rules** (`instructionsRules`, after Memory): instructions, rules, skills and MCP
servers the active project inherits from other coding agents' files, with source, status and
switches; MCP servers need a one-time approval. See `specs/config-inheritance.md`.

**Subagents** (`subagents`) also has **Allow dynamic workflows** (`dynamicWorkflowsEnabled`, on by default): off hides `/workflow`, the workflow tools and the `dynamic-workflows` skill everywhere; each workflow still asks for confirmation before it runs. See `specs/dynamic-workflows.md`, "Availability".

**Coding agents** (`codingAgents`, after Subagents): the external ACP agents detected on the host that runs the active workspace (installed with their command, or not installed with an install hint) and the user's own entries with Add, Edit and Remove. See `specs/external-agents.md`.

**Agent behavior** (`agentBehavior`, after Subagents) has four tabs, one group of settings at a
time: **General** (**Default agent for new tasks**: Default or Orchestrator, `specs/agent-profiles.md`;
**Automatic compaction**; **Prompt suggestions**), **Magic keywords** (`specs/magic-keywords.md`),
**Stream rules** for the user and the active project with the loop monitor (`specs/stream-rules.md`)
and **Prompt templates** (`specs/prompt-templates.md`). **Automatic compaction** sets the percentage (1–100, default 100) of
the model's safe input budget used before compaction; saved changes apply at the next policy check
(`specs/model-context-compaction.md`). **Skills** (`skill`) also has a **Skill curator** card between the scope and
search bar and the skill list (`specs/skill-curator.md`); its per-skill usage table is collapsed
under **Uses per skill**. **Plugins** (`plugin`) lists plugins only: MCP servers and skills have their
own pages, so Plugins has no MCP or Skills tabs (a link that asks Plugins for its MCP list still
shows that list there).

**Audit log** (`auditLog`, after Command sandbox, before Project folders): the tamper-evident log of
tool approvals and runs of this Mac and of each remote host open in the window, with a filter, per-host
**Verify** and **Copy public key**, and **Export shown entries**. See `specs/audit-log.md`.

**Project folders** (`projectFolders`, after Audit log, before Environments): the active
project's main folder and its additional folders with their status (used, or why the agent ignores
one), **Remove**, and **Add** with a path field (and **Choose…** for a local project). A remote
project's folders are paths on its remote host. See `specs/multi-folder-projects.md`.

**Evaluations** (`evaluations`, after Environments): the active local project's evaluation cases, model choice, runs and a results table per model with transcripts and **Rerun**. See `specs/evaluations.md`.

**Experimental** (`experimental`, after Evaluations): switches for the features still in beta or experimental, each the same setting as on the feature's own page. See `specs/experimental-features.md`.

**Connectors** (`connectors`, after MCP, desktop only): the Calendar, Reminders and Contacts switches (`appleConnectorsEnabled`), the live macOS privacy state with **Request access** and **Open System Settings**, and where connector results go. See `specs/apple-connectors.md`. MCP also has **Bundles…** (in the **Add from** menu with **MCP Registry**, **Presets** and **Find on this network**; **New**, refresh and the **…** import menu stay in the toolbar) for installing `.mcpb`/`.dxt` MCP bundles (`specs/mcp-bundles.md`). MCP also has **Use Orvlet from other apps** (off by default; the configuration snippet for `orvlet mcp serve`) and **Inspect** on each connected server (`specs/mcp-server-mode.md`).

**MCP Apps** (`mcpApps`, after Connectors, desktop only): the MCP Apps that connected servers of the active project offer, opened outside a chat in the artifact sandbox. See `specs/mcp-apps.md`, "Apps page".

### Data

| Section | id | Contents |
| --- | --- | --- |
| Data & storage | `dataStorage` | Data storage base folder (`DataBaseDirControl`), the resolved data folder with **Show in Finder**, a note that data and profiles from pre-rename builds are adopted automatically, the **Import from other agents…** entry (the only one), **Edit configuration JSON** (the raw settings editor, `specs/raw-config-editor.md`), a **History** group with **Save prompt history** (`historyPersistence`, `specs/history-persistence.md`), on desktop a **Storage cleanup** group whose **Review and clean up…** opens the Resource Manager's cleanup preview (`specs/storage-cleanup.md`), and on desktop a **Reset** group with **Delete All Data…**. |
| Import & migration | `migration` | Claude Code session import with filters, headed by a link to **Import from other agents…** in Data & storage. |
| Workspace file search | `workspaceFileSearch` | `.orvletignore` editor for the active project, headed "Editing .orvletignore for {project}" with the project path. With no project open, or only **No project** (the `conversation` workspace) active, the editor is not shown; the card says "Open a project to edit its .orvletignore file." No longer hidden. Orvlet never writes `.orvletignore` into a project on its own: until the user saves it here, the file search uses the same initial content (the `.gitignore` rules plus the default exclusions) in memory; an existing file is read and never replaced except by Save. |
| Usage stats | `usage` | Unchanged. |
| Diagnostics | `diagnostics` | Local performance trace **Start recording / Stop recording / Save trace…**, Export logs, Resource manager, log folder **Show in Finder**, and About (app and agent versions via the native About panel). |
| What's new | `whatsNew` | Desktop only, last. The installed version and build (commit, build time, Electron, Chromium, Node.js), "no update checks" with **All releases…** (opens the browser only on click), and the bundled release notes for this version. Help → What's New opens it. See `specs/whats-new.md`. |

## Defaults and single terms

- **Theme.** With no explicit choice the app follows the system appearance (`prefers-color-scheme`).
  An explicit choice is stored in localStorage (`orvlet-theme`, read before first paint) and in
  settings (`themePreference`: `system`, `orvlet-light` or `orvlet-dark`). On the first settings
  snapshot a stored `themePreference` wins; an explicit localStorage choice from before this setting
  is copied to settings once; otherwise nothing is written. In particular, the boot value that a
  stored choice replaces is never saved back, so the stored choice survives every restart, even
  when localStorage disagrees (a cleared, migrated or legacy profile). An unknown stored value is
  ignored without invalidating other settings.
- **Appearance preferences** are one settings value, `appearancePreferences`: `{ version: 1,
  interfaceFont, codeFont, accent, contrast, reduceMotion }`, defined with runtime validation in
  `@orvlet/shared/appearance-preferences`. Defaults: `system` fonts, `default` accent (the
  monochrome Orvlet brand), `system` contrast (follows `prefers-contrast: more`) and `system`
  reduce motion (follows `prefers-reduced-motion`). An invalid field reads as its default without
  touching other fields or other settings. The renderer mirrors the value in localStorage
  (`orvlet-appearance`) so the first frame is painted with it; settings win on the first snapshot.
  They are applied only as attributes and CSS variables on the root element (`data-accent`,
  `data-contrast`, `data-reduce-motion`, `--font-sans`, `--font-mono`; the optional
  `assistantFontSize` (12-20), `fullWidthComposer`, `compactSidebarRows` and `showIgnoredFiles`
  fields are `specs/t3-community-requests.md`); see `DESIGN.md`.
- **Notification preferences** are one settings value, `notificationPreferences`
  (`@orvlet/shared/notification-preferences`). With no stored value the old localStorage sound
  switch (`orvlet-notification-sound-enabled`) seeds the four sound switches once; the master
  switch (`orvlet-notification-enabled`) keeps its key and meaning.
- **Stored settings recovery.** `v2/setting.json` is read field by field: an invalid stored value
  falls back to that field's default (lists and maps keep their valid entries) without touching any
  other setting. A write keeps keys this build does not know and keeps invalid stored values of
  fields the write does not set. A file that cannot be read or parsed as a settings object is copied
  to `setting.json.corrupt-<time>` (exclusive create, never overwritten, one copy per content), left
  in place, and settings writes fail with an error until the user fixes or removes it. Logs name the
  fields and paths, never stored values. No writer replaces an unreadable file: a patch, the
  one-time migration write and the engine preset winners all refuse with
  `UnreadableSettingsFileError`, and **Data storage base folder** checks the file before it copies
  any data, so a refused change copies nothing. Settings shows the
  [unreadable-file banner](#settings-file-could-not-be-read) while this lasts.
- **Read cache.** Each setting service keeps the last parsed, policy-layered result of
  `v2/setting.json` in memory, keyed by the file's identity (inode, size, modification and change
  time from one asynchronous `stat`) and by the same identity of every administrator policy source
  it read (the macOS configuration profile, the managed settings file and the requirements file).
  A `get()` whose keys are unchanged returns a copy of the cached value without reading or parsing
  any file; a change by another process, an editor or the user (a new inode after an atomic rename,
  or a new size or time) is read on the next `get()`. The service drops the cache before and after
  each of its own writes, and every read-modify-write (patches, migration, preset winners, the
  status check before a data-folder change) bypasses the cache and reads the file under the lock.
  A result that marks the file unreadable is never cached, so **Retry** always reads the file again.
  On Windows, where policy can also come from the registry, the policy layer is read on every
  `get()` and only the user file is cached. Callers receive a fresh copy each time, so changing a
  returned object never changes a later read. The cache is private to one service instance in one
  process; it adds no broadcast and no synchronous I/O, and the renderer's settings store remains
  the only owner of the snapshot the UI shows.
- **Concurrent writers.** The main process and every window's Local Host each run a setting service
  over the same `setting.json`. Each read-modify-write (a patch or the one-time migration write)
  holds the cross-process file lock `setting.json.lock` from the read to the atomic rename, so a
  patch from one process never drops a concurrent patch from another
  (`packages/services/test/settingsCrossProcess.test.ts`).
- **Touch ID for high-risk approvals** (`requireUserVerificationForHighRiskApprovals`) defaults to
  off.
- **Continue without my answer after 5 minutes** (`askUserQuestionAutoResolutionEnabled`) defaults
  to on, including for new profiles (no settings file yet). Owner decision 2026-10-20 (row 1622):
  unanswered-question auto-continue ships on by default. A stored value, `true` or `false`, is
  kept: a user who explicitly turned it off keeps it off; only the unset default changed. An
  existing settings file without the key reads as on and the value is written once. Earlier builds
  wrote the full settings object on every change, so a stored `true` cannot be told apart from an
  old default and is kept as is. Disabling the switch snoozes questions that are already waiting;
  re-enabling arms only questions asked afterwards (non-retroactive). Only `AskUserQuestion`
  questions can arm; permission and plan requests never auto-continue.
- **Keep awake while tasks run** is one setting (`keepAwakeWhileRunning`). Automations shows the
  same switch with the same label, noting that it is also in Settings → General.
- **Import from other agents…** has one entry point, in Data & storage. The Settings sidebar has no
  separate import button, and Import & migration links to it.

## Settings sidebar and resource pages

- The sidebar footer (app menu) is its own region below the scrolling navigation, never on top of
  it. It draws no rule of its own: the app sidebar is one tonal surface, and spacing separates the
  footer, the destinations block and the task list. In Settings the footer has no gear button; the labelled **Back to
  workspace** button at the top returns to the workspace.
- When sidebar navigation rows are scrolled out of view, a divider under the header and a short fade at the
  scrolled edge (under the header, above the footer) mark the edge, so no row looks cut in half.
- The main content scroller stays unmasked; an ancestor fade must not dim fixed navigation.
  Scroll position, active-heading detection, deep-link jumps and the sidebar edge cues keep their owners.
- The section title uses `text-ui-xl`; a title badge (Automations' **Beta**) uses the brand token.
- Long pages list their group headings (the `h3` of each subsection; headings inside cards, dialogs and
  lists are not listed) once a page has three or more, as indented text anchors under the active page's
  row in the Settings navigation column (council round 2: no right-hand rail, no second column, no select).
  The anchors follow the scroll position and jump to a heading; they never change a setting. An entry
  names the heading without its item count ("Installed", not "Installed 0").
- Settings rows (`SettingsRow`) keep each control at its natural width (at least 12rem, 17.5rem for
  wide rows) so values are never clipped. A control that does not fit beside a readable label
  wraps to its own line, still right-aligned. Multi-line editors, and text fields in wide rows, take
  their own full-width line. A text setting saved explicitly (`SavedTextSettingRow`) shows its
  full-width field with **Save** directly beside it.
- Project-scoped sections (Code map, Instructions & rules, Project folders, Evaluations, Compare
  models, Workspace file search and Command sandbox) show the same card when no project is active
  (`SettingsNoProjectNotice`), after their introduction; the "No project" conversation workspace is
  not a project.
- Commands, Skills and Hooks: the section header's **New** is the only create action; empty states
  explain and do not repeat it. The "Installed" group header omits its count when it is the only
  group, because the page header already shows the total.

## Essentials

**Essentials** is the first entry in the Settings navigation, above General, and the first item of
the narrow-window page selector. It is a short page with the few settings most people change, each
row the same control (and the same stored value and setter) as on its full page, followed by links
to the full pages. It is a view like **All settings**: it is not stored as the last section, and
opening Settings still lands where it did before. Nothing is removed from or moved out of the full
pages, and search and the A–Z index still reach every page.

| Row | Control | Full page |
| --- | --- | --- |
| App appearance | The same theme segmented control as Appearance (`themePreference`) | Appearance |
| Interface text size | The same size field as Appearance (`uiFontSizePx`) | Appearance |
| Task notifications | The master notification switch | General |
| Send messages with | `ComposerSendShortcutRow` (Enter or ⌘/Ctrl+Enter) | General |

Below the rows, **More settings** lists links that open the full page: **Models & providers**
(Model settings), **Privacy & network**, **Keyboard shortcuts**, **Data & storage** and **All
settings**. Reopening a stacked section scrolls to its heading even when that section
was active before Essentials opened. Text-size buttons keep focus after each step. A link whose page is not available on the current platform is not shown. Strings are in
`packages/ui/src/i18n/locales/en-US-settings-trust.ts`; the page uses `SettingsSubsection`,
`SettingsRow` and the retune type scale (`text-ui-*`). Test ids: `settings-essentials-open` (the
navigation entry), `settings-essentials` (the page), `settings-essentials-link-<sectionId>` and
`settings-essentials-link-index`.

## Settings file could not be read

When the Local Host reports the settings file as unreadable (`getSettingsFileStatus()`,
`unreadable: true`), every Settings page, including Essentials and All settings, shows one
persistent warning banner above the page content (`role="alert"`, test id
`settings-file-unreadable-banner`) until the file can be read again. It says, in plain English, that
Orvlet could not read the settings file; that default settings are in use for this session; that the
file was not changed or overwritten; and that file-backed changes cannot be saved until the file is fixed or removed.
Separate window preferences such as theme, text size and notifications can still be saved locally. It names the file path and, when one was made, the path of the copy saved beside
it. It has two actions:

- **Show file** reveals the settings file in the file manager through
  `IPlatformService.openInFileManager` (desktop only; hidden when the platform has no file manager).
  A failure is shown as a toast.
- **Retry** asks the service for the status again (the service reads the file again; unreadable
  results are never cached). An unreadable result or a failed status call keeps the warning
  and avoids a second settings read. A readable result triggers a fresh settings read. Only a
  successful refresh clears the banner. Every page, including network, terminal, grouping and
  storage controls, shows the recovered values without reopening Settings. Terminal switches and
  the Usage workflows remedy subscribe to the same per-service snapshot. A completed save retires
  reads that started before the write. Retain an unsaved folder choice across a failed save or
  refresh. Clear any prior error when the stored directory matches the user's selection.
  Changing the data directory and saving from the terminal header also refresh this snapshot.
  Retry waits for any newer read started by a completed write before reporting an error.
  Protect unsaved custom shells and shell profiles during refresh, including failed saves.
  The Usage workflow control reports failed saves and clears confirmations on external changes.
  A failed save in Essentials uses the same warning as a failed save in General.

The banner never offers to reset, repair or replace the file, and nothing writes the file
automatically. The status is read when Settings opens and on **Retry**; a Host without the status
method, or a failed initial status call, shows no banner (the save path still refuses to write). Strings are
in `en-US-settings-trust.ts`.

## Search terms

The Settings sidebar quick filter and the Cmd+K palette's settings pages (`specs/ui-redesign.md`,
P0-1) share one list of extra search terms per section, `SECTION_KEYWORDS` in
`packages/ui/src/settings/settingsSidebarFilter.ts`, so a page is found by what it does and not only
by its title. Every page of the Models group also matches "models". The headline features have terms:
Computer Use (accessibility, screen recording), Browser Use (Chrome, profiles), Voice (dictation,
microphone, read aloud), Knowledge (documents, embeddings), Remote control (pair, phone, Tailscale),
Privacy & network (proxy, certificates, approvals) and Web search (search providers by name), as well
as the Models pages (for example "hugging face" finds Model library). Terms are plain English words;
matching is case-insensitive and needs every word of the query.

## Saving settings

A setting is shown as changed only after its save succeeds. The Settings page sends every page-level
save through one helper (`runSettingsSave` in `packages/ui/src/settings/settingsSave.ts`, used as
`runSettingsActionAsync` in `SettingsPage.tsx`), which logs the failure through the UI logger (the
message only, never the value) and reports it exactly once:

- **Switches and choices** show one warning toast, "Settings were not saved: <service message>", and
  keep their previous value. The failure is not rethrown, so a switch's `void` call site never
  produces an unhandled rejection.
- **Text fields** (`InlineSavedTextRow`, `SavedTextSettingRow`) show no toast. The save rejects, the
  field keeps the typed draft, and the reason appears under the field (`role="alert"`) after Enter,
  blur or **Save**; it clears when the draft changes or a later save succeeds. A failed save may be
  retried by the next Enter, blur or **Save**.
- **Data storage base folder** shows the toast and also rejects, so `DataBaseDirControl` keeps its own
  inline error state.
- A settings file that could not be read (`UnreadableSettingsFileError`, code
  `SETTINGS_FILE_UNREADABLE`) is named as such: "Settings could not be saved because the settings
  file could not be read", followed by the service's own text, which names the file, any backup copy
  and the next step.

Errors thrown on settings paths are plain English and say what to do next: a duplicate provider
name ("Another provider is already named ... Choose a different name."), MCP JSON that is not a server
configuration or does not name the server (each says the expected shape), a provider card that cannot
reorder models, and Docker not found for a Docker remote ("Install Docker and start it, then try
again."). No code classifies errors by these messages.

## Where model requests go

The Privacy & network summary is read-only and performs no network request. For each configured
provider it lists the provider name, the host of its base URL, and whether that host is on this Mac
or the local network (`isLocalNetworkHost` from `@orvlet/provider`). Providers without a base URL
are listed as having no network endpoint. The provider list comes from the local host's provider
settings view (`useModelProviders`), which the summary never mutates. The summary also states that
Orvlet sends no telemetry, analytics or crash reports.

## Usage stats

- The lifetime summary shows Total tokens, **Peak day** (the busiest single day's token count,
  `summary.peakDayTokens`, with a tooltip saying so) and Longest session.
- Durations are compact with units attached to the number (`2m`, `1h 5m`, `3d 2h`), matching the
  other compact durations in the app.
- The daily trend chart uses x-monotone interpolation and a y-domain starting at 0, so curves never
  render below the zero baseline.
- **Aggregation** (`usage-stats-builder.ts` over the agent database's `model_usage`, `turn_usage`
  and `tool_usage` rows, which keep 30 days): a request, turn or tool call belongs to the local day
  of its start time in the requested time zone. Models are ordered by tokens, each with its share of
  all model tokens; the favorite model is the first. Tools are ordered by call count with their
  error rate. A day is active when it has model tokens; the current streak counts active days back
  from today and stops at the first empty day, the longest streak is the longest run in the range.
  Heatmap levels are 1–4 by quarter of the busiest day's tokens (0 for an empty day), in weeks of
  seven days from the range start. For `all`, the range starts at the first recorded day.
  Verified by `tests/usage-analytics-aggregation.test.ts` and, through the protocol agent,
  `apps/orvlet-cli/packages/bootstrap/test/v4-turn-data-queries.test.ts`.

## Diagnostics and data actions

All actions reuse existing `IPlatformService` operations: `exportLogs`, `openInFileManager`, and
`executeDesktopCommand` with `OpenResourceManager` or `ShowAbout`. They are shown only on desktop.
No new IPC or network call is added. The resolved data folder is `{dataBaseDir}/.orvlet` and the
log folder `{dataBaseDir}/.orvlet/v2/logs`, where an empty `dataBaseDir` means the home directory.
If the folder cannot be opened (for example when a pre-rename folder is still used in place), the
error is shown as a toast.

## Narrow window

Below the `lg` breakpoint the navigation collapses to an icon rail. On macOS the rail is 88px wide so
it holds the traffic lights, and the content panel starts at the top with the same 4px inset as at
full width; there is no empty band above the panel.
Rail buttons name their section in a tooltip; at full width the label is visible and the row
shows no tooltip.

## Navigation compatibility

- A stored last section or pending intent that names any existing id keeps working.
- `workspaceFileSearch` is no longer in the hidden set; `plugins` remains hidden. `automations` is
  visible again: it holds the **Pull requests and triggers** settings (`specs/pull-request-watch.md`)
  and **Open Automations**; the automation list stays in the Automations view.
  `computerUse` is visible again on the desktop (it was hidden while Computer Use was a placeholder).
- Test ids: every nav entry keeps `testId(TID_SETTINGS_SECTION_NAV, id)`; new controls use ids from
  `packages/shared/src/test-ids.ts`.
