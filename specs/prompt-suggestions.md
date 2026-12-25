# Prompt suggestions

Four kinds of suggestions help the user write the next prompt. Project-file suggestions read local
files only, connected-app suggestions read only the local status of the apps the user already
connected, visible-editor suggestions classify only the lines already visible in the file editor,
and the optional next-prompt suggestion is one small request to the task's own model. None sends a
prompt on its own.

Design references: Codex's empty-composer suggestions and Claude Code's prompt suggestions. No code
was copied.

## Settings

`promptSuggestions` in the app settings (Settings → Agent behavior → **Prompt suggestions**):

- `projectFiles` (default on): suggestions from project files in a new task's empty composer and
  from the active file editor's visible lines.
- `connectedApps` (default on): suggestions from the apps the user connected (see "From connected
  apps"). Reads local status only; no model, no network request of its own.
- `webPages` (default on, row 1906): suggestions and a tip for the web page the browser pane shows
  (`specs/browser-pane-refresh-2026-10.md`). Local, in memory, never sent until a chip is chosen.
- `nextPrompt` (default off): after each answer, ask the task's model for a likely next prompt. The
  switch says that each suggestion is one extra request to the task's model and may cost money.
- `nextPromptCloud` (default off, row 1664): with `nextPrompt` on, also ask when the task's model
  is a cloud provider. Without it the request is made only for a local provider: one whose
  configured API base URL is a loopback address (`isLocalOnlyUrl`) or the built-in Orvlet Engine.
  A provider the settings view does not describe counts as cloud. The switch is shown under
  `nextPrompt` and says that cloud requests may cost money.

A bad stored value reads as absent (the default).

## From project files (new task, empty composer)

- Shown in the new-task composer's header of a local project (not No project, not a remote
  project). At most four chips; clicking one puts its text into the composer, replacing what is
  there (it is not sent).
- Facts, read through the file service when the draft opens (no model, no network):
  `package.json` (its `scripts.test`, `scripts.lint`, `scripts.typecheck` / `scripts.build`), the
  lock file (`pnpm-lock.yaml`, `yarn.lock`, `bun.lockb`, `bun.lock`, else npm), `README.md`
  (present or not), `pyproject.toml`, `Cargo.toml`, `go.mod`, and the number of uncommitted
  changes from the Git summary the header already has.
- Suggestions, in this order, first four that apply:
  1. uncommitted changes → "Review my N uncommitted changes and point out problems"
  2. a test script → "Run `<pm> test` and fix any failing tests" (`npm test` for npm); else
     `pyproject.toml` → "Run the Python tests with pytest and fix any failures"; `Cargo.toml` →
     "Run `cargo test` and fix any failures"; `go.mod` → "Run `go test ./...` and fix any failures"
  3. a lint script → "Run `<pm> run lint` and fix the problems it reports" (a typecheck script
     when there is no lint script: "Run `<pm> run typecheck` and fix the type errors")
  4. `README.md` → "Explain how this project is organized, starting from README.md"; without one →
     "Write a README.md that explains what this project does and how to run it"
- An unreadable or invalid `package.json` counts as absent.
- The chip row stays inside the composer at narrow widths and larger interface font sizes.
  Each chip has a bounded width and truncates its visible text while retaining the complete
  accessible name and hover title. Chips wrap below the workspace controls rather than extending
  over adjacent controls or beyond the input surface. Choosing a truncated chip still inserts its
  complete original prompt. The real renderer's layout and pointer checks are covered by
  `tests/composer-toolbar-layout.electron.mjs`.

## From connected apps (new task, empty composer)

- Shown in the same new-task composer header chips as the project suggestions, for a local project
  only (not No project, not a remote project, not Office mode), when `connectedApps` is on. The
  combined row has at most four chips: with project suggestions present, at most two come from
  connected apps and the rest are project chips; with fewer project chips the apps fill the freed
  slots (`emptyComposerPromptSuggestions`). Clicking a chip puts its text into the composer,
  replacing what is there; it is not sent. Nothing is shown until every enabled source has finished
  its read; a source that is unavailable or fails contributes nothing.
- A connected app is a connection the user already made and that is still usable. This feature never
  connects, starts, authorizes or prompts for anything. Sources, one chip of each first, then the
  rest of each:
  1. **Apple connectors** the user enabled in Settings → Connectors (`appleConnectorsEnabled`) whose
     helper-reported authorization (read only when at least one connector is enabled; with none
     enabled the helper is not launched) (`IPlatformService.getAppleConnectorsStatus`,
     `specs/apple-connectors.md`; reading it never prompts) is `granted`, in the connector order of
     `connectedAppPromptSuggestions`, each with that connector's fixed prompt text. A connector that
     is not enabled, not granted, or whose helper/platform is unsupported is not offered, and Messages
     send permission is never inferred.
  2. **MCP servers** of the project, sorted by name, whose status from the status-only list
     (`IMcpSyncService.listWorkspaceMcpServerStatuses({ mode: "status" })`, which never starts or
     connects a server) is `connected` or `disconnected` (configured and idle). The status-only list
     answers only for servers configured for the user or for this workspace's identity (plus the
     servers the caller names); a live connection the shared status process holds for another
     workspace is never listed, so one project's servers never appear as another project's
     suggestions. A live connection is matched by its connected configuration, not by name
     alone: a same-named server of another project with a different definition lends neither its
     status, its error text nor its sign-in URL; this workspace's server then reads as idle. Servers that are
     `connecting`, `disabled`, `failed` or `untrusted` are not offered. Text: `Show what the
     "<name>" connector can do and suggest a useful first step for this project`, where the name is
     the user's own configured server label with control characters removed and at most 60
     characters (`mcpConnectorPromptSuggestions`).
- The workspace is identified by `workspaceIdentity?.trim() || workspacePath`; the status read
  carries the explicit identity when there is one, and a result for another identity is dropped. A
  workspace with a remote identity renders nothing and reads nothing. No read starts before the saved
  settings have loaded, so a saved opt-out is honored from the first moment. The reads happen once per
  workspace identity, enabled-connector set and mount (a settings refresh that keeps the same
  connectors does not read again); there is no polling and no retry. The composer's status read
  asks the Host not to re-ask a newly started status process when the read times out
  (`timeoutRetry: false`); the timeout is reported and no chip is shown. Settings' own reads keep
  that one recovery retry. The process manager's existing handling of an unresponsive status
  process is unchanged. A failed read shows nothing and
  logs no server names or paths.
- A chip carries no connection data: only fixed connector prompts and the user's own server label.
  Tools, resources, account data and event text are never read, and unrelated apps are never named.
- The starter prompts of `specs/ui-redesign.md` P1-4 share this row under the same cap of
  four: web-page chips first, then the combined project and connected-app chips above, then the
  starters fill only the slots left free. A starter never displaces a project-file or
  connected-app chip, so with four specific chips no starter is shown.
- Starters show what Orvlet can do (`starterPromptsFor` in `v4/composer/starterPrompts.ts`), in
  this order, each only when what it shows is available here:
  - **Review my uncommitted changes** when the workspace's Git status reports more than zero
    changed files (left out when a project chip already offers a review);
  - **Research a website in the built-in browser** when the bundled Browser Use plugin is enabled;
  - **Ask several models and compare** (inserts `/council `) where this window is the desktop on a
    local workspace (read from the desktop's design-canvas opener, which is available there);
  - then the generic starters (`STARTER_PROMPTS`: summarize a document, explain code, plan my week).
- The starters are fixed local text gated on values the composer already holds: the change count
  it receives, the plugin list the composer's Browser switch loaded (an unloaded list reads as
  off) and the desktop's design-canvas opener. Showing them requests no status, starts nothing and
  is not governed by the `connectedApps` switch (turning that switch off still reads no app status
  and shows no connected-app chip). Picking a starter only inserts its text into the composer; the
  user finishes and sends it. A remote workspace shows no chips at all, starters included. This
  replaces the 2026-11-04 wording, which kept three fixed generic starters; the four-chip balance
  above is unchanged.
- There is no design-canvas starter. Starters only show in a draft (the draft composer footer), and
  the draft send refuses `/design <brief>` until a task exists (`specs/design-mode.md`), so a chip
  inserting `/design ` would always end in a blocked send. The canvas stays reachable from an open
  task through `/design` and the composer's Design button.

## From visible editor lines

- When `projectFiles` is on, the editable Files-pane CodeMirror view classifies only the text in its
  current `EditorView.visibleRanges`. This applies to the file already open in the editor; it does
  not read additional files. The classifier inspects at most 80 visible lines and 8,000 characters.
  The renderer discards the source text after computing a suggestion: it is not sent to a model or
  service, logged, or persisted.
- At most one local suggestion is shown in the editor, using these rules in priority order:
  1. A visible `TODO`, `FIXME` or `XXX` suggests: "Resolve the TODO, FIXME, or XXX marker shown in
     the visible code and add a focused test."
  2. A visible test declaration or assertion suggests: "Check the tests shown in the visible code
     for an important missing case."
  3. A visible error path (`try`, `catch`, `throw`, `raise` or `Result<`) suggests: "Review the
     failure path shown in the visible code and add a test."
- If none of those signals is visible, no suggestion is shown. Scrolling or editing reclassifies the
  visible text. Dismiss and Use hide the current suggestion until a different suggestion is produced
  or the editor is closed. Turning `projectFiles` off removes the chip.
- **Use** adds the prompt to the matching workspace composer for review and never submits it. When
  no composer for that workspace accepts it, the prompt is placed in that workspace's new-task
  draft. Matching uses `workspaceIdentity?.trim() || workspacePath`; equal filesystem paths do not
  merge distinct remote workspace identities.

## Next prompt (after each answer)

- When on, after a turn of the open task finishes successfully and the composer is empty, the
  pane asks the task's model once for a suggestion (`IOrvletAgentService.generateWorkspaceText`,
  query source `prompt_suggestion`, the task's provider and model at its lowest reasoning level,
  64 output tokens, 30-second timeout). The request carries the last eight user and assistant
  text rows of the transcript (visible text only; no tool output, reasoning or attachments), at
  most 6,000 characters, and an instruction to answer with only the user's likely next prompt.
- The answer's first non-empty line is used, without surrounding quotes or a "Next prompt:"
  label, at most 200 characters. An empty answer, an error or a line that reads like an answer to
  the user rather than a prompt (starts with "I ", "Sure", "Here") shows nothing.
- It appears as ghost text in the empty composer (row 1664): the suggestion is drawn in the
  editor's placeholder position in the subtle text colour with a "Tab to use" hint, and is exposed
  to assistive technology as the editor's description ("Suggested next prompt: …"). **Tab** inserts
  it as an editable draft (not sent; the cursor at its end); typing any character, pasting, or
  **Escape** dismisses it; Tab while no suggestion is shown keeps its existing meaning. The chip
  above the composer ("Suggested: …" with **Use** and **Dismiss**) remains for pointer users. A new
  turn, switching task or turning a setting off removes it. Nothing is stored or sent
  automatically.
- No request is made while the composer has text (the user is typing), and a request is never
  retried.
- The existing renderer hook owns the ephemeral request admission, accepted suggestion and
  dismissal. Its active owner generation includes the actual agent service, canonical workspace
  identity (`workspaceIdentity?.trim() || workspacePath`), settings service and the current
  successful task/turn.
  Equal filesystem paths or colliding task/turn IDs do not share remote state. Requests carry a
  trimmed non-empty explicit workspace identity; otherwise the path is the fallback.
- Each eligible active owner generation may issue at most one suggestion request. Renders,
  StrictMode effect replay, empty/error replies and dismissal do not retry it. A committed switch
  of service, workspace or turn retires the old generation in the layout lifetime, before a passive
  reset; returning to the same IDs creates a new generation. A speculative render that suspends or
  is abandoned cannot retire the still-committed owner or dismiss its empty composer. A response
  or Dismiss callback from a retired
  generation cannot replace or hide the current owner's suggestion. Disposal rejects late
  completions. Typing after a request retires its result without another request when the
  composer empties. Typing before the first eligible request does not consume admission.
- The existing settings service remains the authority for opt-in. The public settings hook must
  adopt the current provider and complete its fresh read without error before a new request or
  chip is eligible. This also applies to returning or remounting a provider with cached enabled
  settings. A disabled preference or failed fresh read cannot authorize from that retained cache.
  An ordinary refresh of the same enabled provider keeps the existing owner and request admission;
  it cannot issue another suggestion request. A reply already admitted by that owner can wait for
  the successful enabled refresh, while committed typing or replacement still retires it. There is
  no new preference store, persistence, registry, service request path, automatic submission or
  approval decision.

## Verification

- `packages/ui/test/promptSuggestions.test.ts`: project suggestions from file facts (package
  managers, script choices, Python/Rust/Go, README, uncommitted changes, the limit of four, bad
  `package.json`), bounded visible-range extraction and local classifier priority/limits, the
  next-prompt request (row selection, limits, lowest reasoning level) and answer parsing (quotes,
  labels, answer-like lines, length), and the settings defaults.
- `packages/ui/test/connectedAppPromptSuggestions.v153-row-873.test.ts`: Apple enablement, helper
  and permission gating, connector order, and the four-chip source balance.
- `apps/orvlet-cli/packages/bootstrap/test/mcp-status-scoping-row873.test.ts`: the actual status-only
  `mcp/list` result of one workspace omits a live server another project connected through the shared
  status process, keeps caller-named servers, never connects, and ignores a same-named live server
  whose configuration differs (no error text or sign-in URL). `apps/orvlet-cli/packages/adapters/test/mcp-pool-live-configs-row873.test.ts`:
  a pool lease reports each live server's configuration.
- `packages/services/test/mcpStatusTimeoutRetryRow873.test.ts`: `timeoutRetry: false` makes one
  attempt and reports the timeout; the default keeps its one retry.
- `packages/ui/test/connectedAppPromptSuggestionsRow873.test.tsx`: the MCP helper (statuses offered,
  sorting, sanitizing, bounds) and the mounted `ProjectPromptSuggestions` with real settings and
  service providers: the status-only list is the only service call, Apple and MCP chips combine with
  project chips under the four-chip cap with no starter shown, remote identities render nothing and
  read nothing, `connectedApps: false` reads no status and the starters fill the slots after the
  README project chip, failures leave the project chips and the starters that fill after them, a
  late or other-workspace result is dropped, nothing is reread, and Use fills the composer without
  submitting.
- `packages/ui/test/viewportPromptSuggestion.test.ts`: the visible-editor prompt chip renders and
  Use/Dismiss remain explicit user actions.
- `apps/orvlet-cli/packages/bootstrap/test/v4-prompt-suggestion.test.ts`: after a real turn of the
  protocol agent with a scripted model on 127.0.0.1, the request built from the transcript rows
  goes through `workspace/generateText` and the parsed suggestion is the model's line.

- `packages/ui/test/composerV508Additions.test.tsx` (row 1664): ghost text rendered by the real
  composer plugins in a Lexical editor (JSDOM) with its "Suggested next prompt" description, Tab
  inserting it unsent, Escape dismissing, typing hiding it, Tab without a suggestion keeping its
  meaning, and the provider locality rule (`isLocalModelProvider`: loopback and Apple local,
  others cloud) with the settings defaults (`nextPrompt` and `nextPromptCloud` off).
  `packages/ui/test/promptSuggestions.test.ts` covers the request and answer parsing above.
- `tests/composer-v508-real-app.electron.mjs` (row 1664): in the built app with a loopback model,
  one suggestion request after a turn, ghost text, Tab inserting it unsent; typing replacing the
  ghost text with no further request; no request while the composer has text when a turn ends; and
  no request after Settings turns the next-prompt suggestion off.
  `tests/next-prompt-local-model.electron.mjs` runs the same first check against a real local model
  (Ollama on 127.0.0.1), recording the suggestion request and the model's answer.
- `packages/ui/test/nextPromptSuggestionOrderingRow873.test.tsx`: the actual hook mounted through
  the public service/platform providers and settings hook with controlled text-generation replies;
  service/workspace/turn replacement, return-to-owner generations, stale replies and Dismiss,
  canonical identity fallback, opt-in/fresh-read readiness, same-provider refresh without readmission,
  failed and cached reads, suspended/abandoned renders, typing, disposal, StrictMode, request limits
  and explicit Use.
  These source checks do not qualify real desktop/model execution or promote row873 to Have.
