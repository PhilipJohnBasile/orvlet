# AI completions in the file editor (ghost text, Tab to accept, jump and import)

> **Status: implemented for the file editor** (`specs/file-editor.md`, "AI completions"). Earlier
> simulations named in older revisions of this document (`InlineTabCompletionDialog`,
> `inlineCompletionService`, a command palette entry) were removed on 2026-09-29 and are not part
> of this design.

## Goal

While the user types in the file editor, a model the user chose proposes the code that follows the
cursor. The proposal is grey **ghost text** that is never part of the document until the user
accepts it. It may span several lines and follows the indentation of the code around it. **Tab**
accepts it; afterwards Tab can apply an **import** the language server offers for a name the
accepted text introduced, or **jump** to the next problem in the file. Nothing is sent anywhere
unless the user turned the feature on, and the editor always says which provider and model receive
the code.

## Ownership and event order

```
renderer: ghostText extension (codemirror/ghostText.ts, one per editor view)
  owns: debounce timer, the one in-flight request id, the shown suggestion, its anchor
    │ IEditorCompletionService.complete({ requestId, workspace, fileName, languageId, prefix, suffix, … })
    ▼
Local Host: EditorCompletionService (packages/services/src/editor-completions)
  owns: provider/model resolution, prompt building, the request and its cancellation
    ├─ FIM path: POST {baseUrl}/completions on a keyless local OpenAI-compatible endpoint,
    │            an authenticated loopback OpenAI-compatible endpoint with a plain bearer key
    │            (such as wisp-fim or wisp-gateway with WISP_SERVE_TOKEN), or this window's
    │            Orvlet Engine (its loopback endpoint and per-process token)
    └─ chat path: IOrvletAgentService.generateWorkspaceText (the agent runtime's model layer)
```

1. A document change made by typing (`input.type`, not paste, undo, deletion, a remote change or
   a change with several cursors) at a single empty cursor resets the debounce timer to the
   **Completion delay**. Moving the cursor, a selection, a deletion, Escape, blur, a composition
   (IME) or Vim normal mode clears the timer and any suggestion.
2. When the timer fires, the extension cancels the previous request (if any), takes a new
   `requestId`, records the document version and cursor position, and calls `complete`.
3. The Host validates the request (sizes, workspace, settings), resolves the model and sends it.
   `cancel({ requestId })` aborts the request (the agent runtime's operation is cancelled with it).
4. **Stale-result rule.** A result is shown only when its `requestId` is still the extension's
   current one and the document and cursor are exactly as they were when it was requested. If the
   user typed characters that are a prefix of the suggestion meanwhile, the suggestion is kept and
   shortened by what was typed (this is a local check; no new request is made). Anything else drops
   it. There is never more than one request per editor in flight, and no retry: a failed request
   shows its reason once in the editor's status row and the next pause in typing tries again.

## Settings (Settings → Appearance → File editor, renderer-local like the other editor settings)

- **AI completions**: off by default.
- **Completion model**: an optional `completionModel: { providerId, modelId } | null`
  setting. `null` (also the default for existing settings) follows the current chat
  model. The picker offers configured eligible local FIM models and retains a saved
  selection even if it disappears from the picker results. The renderer's file editor
  settings store owns this choice. Changing it replaces the ghost-text source and
  cancels its pending request. Edit suggestions and multi-file Edit Flow continue to
  use the current chat model and their existing consent scopes.
- **Wisp-2 0.8B (local autocomplete)** appears on Apple Silicon when the Orvlet Engine
  is available. Download requires a click and uses the pinned MLX checkpoint. Using an
  installed copy sets the Completion model only. Startup performs no network request
  for this recommendation and never downloads weights automatically. See
  `specs/wisp-fim-model-library.md`.
- **Completion delay**: 0–2,000 ms, default 30 ms (the pause after the last keystroke before a
  request is sent; `COMPLETION_DELAY_MIN_MS = 0`). Existing saved delays within `0–2,000 ms` are
  preserved unchanged so users who chose a longer pause keep it, while local sub-40 ms FIM sidecars
  no longer wait behind an artificial 350 ms floor. The editor status shows the latency of the last
  completion ("Completion in 420 ms"), so the delay can be tuned against the model's speed.
- **Multi-line completions**: on by default; off keeps only the first line of a suggestion.
- **Fill-in-the-middle format**: Automatic (default), Qwen, DeepSeek, StarCoder or Off (Off always
  uses the chat path). Automatic picks from the model id: `qwen…coder` and Wisp → Qwen, `deepseek…coder` →
  DeepSeek, `starcoder` → StarCoder, anything else uses the chat path.
- Turning completions on in Settings shows which provider and model will receive code. For a remote
  provider without an existing inline or broader Edit Flow consent it asks before enabling; if the
  selected provider changes while completions are on, the editor status offers **Allow…** after the
  Host refuses the unconsented provider. The confirmation names the provider and model and happens
  before model code is sent. It is remembered per provider id for inline completions and edit
  suggestions, separately from Edit Flow's project-diff consent, so allowing cursor context does not
  allow project-wide diffs. An explicit Edit Flow confirmation remains a valid broader grant because
  its prompt also covered AI completions, and is stored separately. Provider ids saved by older
  versions in the shared `completionConsentProviderIds` field remain accepted for inline completions
  only because their source prompt may have covered cursor context alone; Edit Flow asks again before
  sending project diffs. The Host refuses a remote completion unless the request carries consent for
  that provider.

## Host operation (`IEditorCompletionService`, channel `editor-completions`, Local Host only)

- `describe({ workspacePath, workspaceIdentity?, fimFormat, modelOverride? })` → `{ available, providerId, providerName,
modelId, local, path: "fim" | "chat", reason? }`. The Host resolves the override or
  the current preferred model (the same selection used for commit messages) against
  the provider registry. An override naming a missing provider is unavailable.
  "Local" is the
  privacy filter's decision (`resolvePrivacyFilterPolicy(api).remoteEndpoint` is false): an address
  on this Mac or the local network that the user marked `endpointLocality: "remote"` (a gateway that
  forwards to a cloud service) is remote, so it needs consent and never gets the FIM path.
- `complete(request)` validates at runtime (`packages/shared/src/editorCompletions.ts`): `requestId`
  (≤ 128 chars), `workspacePath`, optional `workspaceIdentity`, `fileName` (a base name, not a
  path; it is sent to the model), `languageId`, `prefix` ≤ 8,000 characters, `suffix` ≤ 2,000
  characters (the renderer cuts both at line boundaries), `indentUnit`, `multiline`, `fimFormat`,
  `maxLines` 1–16 (default 8), `remoteConsentProviderId?`, and `modelOverride?`.
  The optional override is the same strict provider/model pair accepted by `describe`.
  It follows the same privacy, consent, file and endpoint checks as the default
  selection. Results: `{ status: "ok", text,
providerId, modelId, path, latencyMs }`, `{ status: "empty" }`, `{ status: "cancelled" }`,
  `{ status: "unavailable" | "needs-consent" | "failed", message }`.
- **FIM path.** Used only when a FIM format applies, the provider's privacy filter is off, and
  one of:
  - the provider is an OpenAI-compatible endpoint (API type OpenAI Chat Completions) whose base URL is
    on this Mac or the local network and that has no API key, header credential or credential source;
    or
  - the provider is a loopback OpenAI-compatible endpoint (such as `wisp-fim`, `wisp-gateway`, or
    another loopback server on this Mac, not marked `endpointLocality: "remote"`) configured with a
    plain bearer API key (such as `WISP_SERVE_TOKEN`) and no custom headers or external credential
    source. The Host resolves the saved API key per request, refuses non-loopback endpoints before
    sending code, sends `Authorization: Bearer` only to the configured origin with `redirect: "error"`,
    and never logs or returns the token; or
  - the provider is the **Orvlet Engine** (its template, or its placeholder endpoint) and this Host
    has the engine (the desktop Local Host; a remote or web Host has none and uses the chat path).
    The engine serves raw `POST /v1/completions` (specs/orvlet-engine-runtime-parity.md, "Raw
    completions"). The Host asks its engine port for the running engine's endpoint and token for each
    request (a restarted engine has a new port and token; asking may start the engine, as a chat
    request would), refuses any endpoint that is not a loopback address before sending, and sends the
    token as `Authorization: Bearer`. The token is never logged or returned to the renderer.

  For the native Wisp-2.1 Fast and Pro MLX selections, the Local Host sends a single
  authenticated `POST {baseUrl}/fim/completions` with structured prefix and suffix,
  SPM layout and temperature zero. The Host owns cancellation and disables process-wide single-flight so independent editor windows cannot supersede one another. The Host supplies approved neighbor snippets to the bounded workspace index on the same request.
  The Engine ranks admitted snippets and encodes a bounded repository header before the FIM markers. The header uses an anonymous repository name and workspace-relative file paths. The cursor prefix has its own token budget. The same deadline,
  output budget, redirect policy and response contract apply. For raw FIM templates,
  neutralize control tokens in user text before inserting trusted format delimiters.
  The editor rounds the start of an overlong prefix forward in 2,048 UTF-16 unit steps,
  preferring a complete line while retaining cursor context on very long lines.

  The desktop editor subscribes to its random request ID before calling `complete`. When it
  requests previews for native Wisp, the Host asks for SSE and publishes shaped snapshots
  over the request-scoped RPC event. It requires a successful finish and the terminal
  marker before reporting completion latency. A selection change, edit, Escape, blur or
  editor teardown invalidates the streaming request. Tab inserts the currently displayed
  snapshot as one edit and cancels further delivery. Buffered callers retain their contract.

  The CPU integration test mounts the file editor, uses the completion service over the
  production channel protocol, and holds a loopback SSE response open after its first preview.
  It checks that Tab inserts the visible snapshot as one undoable edit and aborts the request.
  It also delays cancellation at the Host so late preview and final responses can reach the
  renderer after Tab, Escape, a cursor move or an edit. The renderer drops these stale responses.

  For the other FIM selections the Host sends one `POST {baseUrl}/completions` with `{ model, prompt: formatFimPrompt(prefix, suffix, format),
max_tokens: 64 per line × maxLines (at most 512), temperature: 0.2, stream: false, stop: [the
format's end tokens, "\n\n\n"] }` (`packages/shared/src/inlineCompletions.ts`), with a 20 s
  deadline and the request's abort signal, `redirect: "error"` (a redirect could hand the code to
  another host), no retries and no proxy (the endpoint is local). Only
  `choices[0].text` is read.

- **Chat path** (every other model, including Orvlet Engine models without a FIM format, and cloud
  providers): one
  `generateWorkspaceText` call through the agent runtime (so provider credentials, the privacy
  filter, request headers and proxies are applied exactly as for chat), `querySource:
"editor_completion"`, `maxOutputTokens` 64 per line × maxLines (at most 512), a 20 s deadline,
  and a fixed instruction: complete the code at the marker `<|cursor|>` in the file, reply with only
  the text to insert, no explanations, no code fences, do not repeat text before or after the
  cursor. Chat models are slower than fill-in-the-middle models; the settings row says which path
  the current model uses.
- **Files that may contain secrets.** A name is not enough (a link named `innocent.txt` may point to
  `.env`, and `.kube/config` or anything under `.ssh/` is secret by its folder). Every `complete` and
  `suggestEdit` request carries the file's absolute `path` (it is used only for this check and never
  sent to the model; the model still gets only the base name, which must equal the path's base name).
  Before anything is sent the Host resolves the path with the same check as the edit flow
  (`checkEditFlowPaths`, `specs/editor-edit-flow.md`): its real path inside the project's real root,
  a regular file, not a hard link (under `node_modules` too), and `isSecretFilePath` false for the
  path and for its real path. A refused file answers `{ status: "unavailable", message: "AI
completions are off for files that may contain secrets." }`. The renderer asks the same check when
  an editor opens a file and again whenever the file is loaded or reloaded from disk (a new version),
  and attaches neither ghost text nor edit suggestions to a refused file.
- **One model request at a time per editor.** A completion request is not started while an edit
  suggestion request of the same editor is in flight (it waits half the delay, at most 3 times), and
  the other way round (`specs/edit-suggestions.md`).
- Local Qwen-format FIM (including Wisp) may include up to two recently viewed files with the
  same extension. The window's draft store owns a bounded list of recent editor keys. The optional
  request field `contextPaths` carries only paths from the same workspace identity. The Host
  rechecks the resolved provider, skips context for privacy-filtered or remote endpoints, and
  applies `checkEditFlowPaths` to the candidates. A refused, unreadable, binary, changed or
  secret file is omitted. Only regular, singly linked files inside the workspace qualify.
  The Host reads at most 768 bytes from the beginning of each candidate. Qwen's
  `<|file_sep|>` sections contain base names and are prepended to the cursor prefix in stable
  recent-file order before the FIM markers, after a fixed anonymous repo header. All added
  text together, including headers and the active name, is capped at 1,536 UTF-16 code units.
  With no eligible context the Host sends the original single-file prompt.
  Chat, DeepSeek and StarCoder retain their single-file prompts. The Host sends no absolute paths to the model.
  Logs may include request ids, lengths, latency and outcomes. They omit code and completions.
- **Cross-file `<|file_sep|>` symbol & recent-edit packing (row 3413):** When a local, non-privacy-filtered
  Qwen-format FIM request carries an explicit `contextTokenBudget` (`1,200`–`3,400` tokens) or `recentEdits`
  (up to 8 bounded diff/accepted hunks of at most 4,096 characters each, populated by the editor after
  accepted completions or by callers directly), the Local Host routes context assembly through
  `packContext` and `RecentEdits` (`@orvlet/shared/fim-context-packer`, via
  `packages/services/src/editor-completions/fimContextPacking.ts`). Admitted sibling files are checked with
  the same `checkEditFlowPaths` + `O_NOFOLLOW` + TOCTOU inode/ctime/nlink + secret-file guards (reading up
  to 2 MiB per regular non-binary UTF-8 file), top-level symbol signatures are extracted, files over 420
  lines fall back to rare-IDF focused excerpts, all FIM/chat/think/tool control sentinels are neutralized
  before emitting `<|file_sep|>` framing, and per-workspace `RecentEdits` rings are keyed strictly by
  `workspaceIdentity?.trim() || workspacePath` so remote and local workspaces never share edit history.
  Default requests without `contextTokenBudget` or `recentEdits` preserve the existing 768-byte / 1,536-char
  `formatFimRepoContext` path unchanged.

## Comparing completion models

Settings → Appearance → File editor → **Compare completion models** runs a preregistered comparison
of local FIM models on the project's own code (row 1716): `specs/inline-completion-comparison.md`.

## Shaping the suggestion (`packages/shared/src/inlineCompletions.ts`, pure, tested)

`shapeCompletion(raw, context)`:

1. Removes a surrounding Markdown code fence and a leading repeat of the text before the cursor on
   its line (chat models often echo it).
2. Cuts the suggestion where it starts repeating the text after the cursor (the longest overlap of
   the suggestion's end with the suffix's start is removed; a suggestion equal to the suffix's
   start is empty).
3. Converts leading tabs/spaces of continuation lines to the file's indent unit, and re-bases them
   when the model returned them unindented relative to the cursor's line.
4. Keeps at most `maxLines` lines (one when **Multi-line** is off), stops at the first line whose
   indentation is less than the cursor line's when the cursor line opened a block, and drops
   trailing blank lines. An empty or whitespace-only result is no suggestion.

## Display and keys (`codemirror/ghostText.ts`, an original CodeMirror extension)

- The first line is an inline widget after the cursor; further lines are a block widget below the
  cursor's line, in the editor font, with the `--color-foreground-subtlest` color and no
  background, so it reads as a hint. It is `aria-hidden`, and a polite live region announces
  "Suggestion available, Tab to accept" once per suggestion.
- **Tab** inserts the whole suggestion as one undoable change (`userEvent: "input.complete"`) and
  moves the cursor to its end. **⌘→** inserts up to the end of the next word. **Escape** dismisses
  it (and, as everywhere in the editor, makes the next Tab leave the editor). Typing a character the
  suggestion continues with keeps the rest; any other change dismisses it.
- **Tab to import.** After an accepted suggestion, when a language server is connected, the editor
  waits for the server's next diagnostics for the file (at most 2 s). For diagnostics inside the
  inserted range it asks for code actions of kind `quickfix` and keeps those whose title starts
  with "Add import" or "Update import" (typescript-language-server, pyright and gopls use these
  titles). The first becomes a hint at the cursor ("⇥ Add import from "react""); **Tab** applies its
  edit as one undoable change. Escape, typing or moving the cursor drops the hint.
- **Tab to jump.** After an accepted suggestion (and after an import), when the file has an error
  diagnostic below the cursor, a hint "⇥ Next problem, line 42" appears; **Tab** moves the cursor
  there. With completions on and no suggestion or hint, Tab directly before a closing delimiter
  that follows other text on the line (`)`, `]`, `}`, quotes, `;`, `>`; `detectTabToJump`) moves
  past it; in leading whitespace Tab always indents.
- The Tab priority is: suggestion, edit suggestion (`specs/edit-suggestions.md`), import hint, jump
  hint, next-edit location (`specs/next-edit-suggestions.md`), delimiter jump, indentation. Escape
  followed by Tab always leaves the editor.

## Verification

- `tests/inline-tab-completion.test.ts`: FIM formats, `shapeCompletion` (fences, echo,
  suffix overlap, re-indentation, block end, max lines), format detection from model ids.
- `packages/services/test/editorCompletionService.test.ts`: a scripted fake model on `127.0.0.1`
  serving `/v1/completions` (FIM path: the exact prompt with the format's tokens, stop tokens, the
  abort) and a fake agent service for the chat path; validation, consent for remote providers,
  eligibility rules (credential, privacy filter), the Orvlet Engine FIM path (a scripted fake engine
  on `127.0.0.1` that requires the Bearer token, the endpoint asked per request, a non-loopback
  endpoint refused, no engine port → chat path), cancellation, timeouts without retry.
- The engine route itself is tested in the engine's `swift test` (fake responder) and, when a model
  is present offline, against a real MLX and GGUF model.
- `packages/ui/test/ghostText.test.ts` (jsdom, real CodeMirror): debounce and the delay setting,
  the stale-result rule, typing through a suggestion, Tab accept as one undo step, ⌘→ next word,
  Escape, multi-line block widget, import hint and jump hint, delimiter jump, Escape-then-Tab.
- Real app: the isolated Electron run with a scripted fake model on `127.0.0.1` configured as an
  OpenAI-compatible provider shows ghost text, Tab accepts it; a real small FIM model is reported
  separately when one is available: `tests/fixtures/ghost-text-real-model-app.mjs` (llama-server on
  a private loopback port) and `tests/fixtures/ghost-text-engine-real-model-app.mjs` (the bundled
  Orvlet Engine provider serving raw `/v1/completions` for a local GGUF; the engine log must record
  the request with status 200).
