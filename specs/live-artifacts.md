# Live artifacts

A live artifact is an HTML artifact (`specs/artifacts.md`) that declares capabilities it wants from
Orvlet: keep a little state, ask the task's model a one-shot question, or call tools. Each capability
is off unless the page declares it **and** the user enables it for that artifact on first use. The
page stays in the artifact sandbox: no Node, no network (beyond CDN files the user already approved),
no popups, no navigation away, and no access to the Orvlet interface. The only way out is a
postMessage bridge with a strict schema.

## Declaring capabilities

The entry HTML declares capabilities with two `<meta>` tags:

```html
<meta name="orvlet-capabilities" content="state model tools">
<meta name="orvlet-tools" content="Read Glob">
```

- `orvlet-capabilities` lists any of `state`, `model`, `tools` and `downloads`, separated by spaces or commas.
  Unknown words are ignored. Only the first tag counts.
- `orvlet-tools` lists the tool names the page may ask for (at most 16, each
  `[A-Za-z][A-Za-z0-9_.-]{0,127}`). A page that declares `tools` without this list can call nothing.
- The declaration is parsed by `parseLiveArtifactDeclaration` (`packages/shared/src/liveArtifacts.ts`)
  from the entry text of the version being shown. Pages without a declaration are ordinary
  artifacts and get no bridge at all. SVG, Markdown, Mermaid and images are never live.

## Sandbox

- A version with a declaration is mounted with `live: { artifactId }`. Main serves it from the host
  `live-<40 hex>` (a SHA-256 of the task key and artifact id), so each live artifact is its own
  origin: two live artifacts never share storage, and an ordinary artifact of the same task is a
  different origin. Task keys starting with `live-` or `mcp-` are hashed to `t-…` hosts.
- The response policy is the ordinary artifact policy (`specs/artifacts.md`): `connect-src 'self'`,
  `frame-src 'none'`, no workers, the partition's request filter, the blackhole proxy and the
  WebRTC policy all apply unchanged.
- `will-attach-webview` gives a `live-` guest exactly one preload chosen by Main
  (`packages/desktop/src/preload/artifactLiveBridge.ts`); a renderer-supplied preload is removed as
  for every artifact guest. Ordinary artifacts keep no preload.
- The preload exposes nothing to the page. In its isolated world it listens for `message` events
  whose `source` is the page's own window and whose data is a bridge request (below) of at most
  64 KiB as JSON, and forwards the JSON to the embedding renderer with `ipcRenderer.sendToHost`. It
  posts bridge responses from the renderer back into the page with `window.postMessage`. Anything
  else is dropped. Relay decisions are the pure `relayLiveArtifactPageMessage` /
  `relayLiveArtifactHostMessage` functions in `packages/shared/src/liveArtifacts.ts`.
- Navigation to another origin, `window.open`, downloads, permissions and top-level access stay
  refused by the partition; the guest is the top of its own webview and has no path to the Orvlet
  window.

## Bridge protocol

The page sends requests with `window.postMessage(request, "*")` and listens for responses on
`window`:

```js
// request
{ type: "orvlet:live-request", id: "1", method: "state.get", params: { key: "count" } }
// response
{ type: "orvlet:live-response", id: "1", result: { value: 3 } }
{ type: "orvlet:live-response", id: "1", error: { code: -32010, message: "…" } }
```

- `id` is a string (≤ 128 characters) or a finite number; `method` is one of the names below;
  `params` is an object when present. The renderer validates every request again
  (`packages/ui/src/artifacts/liveArtifactBridge.ts`); extra top-level fields are refused.
- Limits: 60 requests per 10 s, one model request and one tool call in flight, 10 model requests and
  20 tool calls per minute. A request over a limit gets `-32005`.
- Error codes: `-32600` invalid request, `-32601` unknown method, `-32602` invalid params, `-32005`
  rate limited, `-32010` capability not declared, `-32011` capability not enabled by the user,
  `-32012` model budget used up, `-32013` state limit exceeded, `-32014` tool not declared,
  `-32603` the call failed.

| Method | Capability | Params | Result |
| --- | --- | --- | --- |
| `capabilities.get` | none | – | `{ declared, enabled, tools, modelBudget: { limitTokens, usedTokens }, stateLimits }` |
| `state.get` | `state` | `{ key }` | `{ value }` (`null` when missing) |
| `state.set` | `state` | `{ key, value }` | `{ bytesUsed }` |
| `state.delete` | `state` | `{ key }` | `{ bytesUsed }` |
| `state.keys` | `state` | – | `{ keys }` |
| `model.ask` | `model` | `{ prompt, maxOutputTokens? }` | `{ text, usedTokens, remainingTokens }` |
| `tools.call` | `tools` | `{ name, arguments? }` | `{ content: [{ type: "text", text }], isError? }` |
| `downloads.save` | `downloads` | `{ filename, mimeType?, text? \| base64? }` | `{ status }` |

## Consent

- A method whose capability the page did not declare is refused with `-32010` and no prompt.
- The first request for a declared capability that the user has not decided shows a prompt in the
  artifact pane: **This page wants to:** followed by the capability ("keep its own data (up to
  128 KiB)", "ask the task's model (budget: 20,000 tokens)", "call these tools: Read, Glob; each call
  asks for approval in the task"), with **Allow** and **Don't allow**. Concurrent requests for the
  same capability share the prompt. Declining answers `-32011` and is remembered.
- **Changed tool lists.** Allowing `tools` records the tools the prompt named (`toolsConsented`
  in the record). Decisions belong to the artifact, not a version, so a later version that
  declares a tool outside that list counts as undecided for `tools`: its first tool call shows the
  prompt again with the new list (and the strip shows "Asks first"), and nothing runs before the
  answer. A version that declares fewer tools needs no new answer; a denial stays a denial. A
  record written before this rule has no list and asks once.
- The pane's **Page permissions** strip lists each declared capability with its state and lets the
  user turn it on or off again. Turning a capability off never deletes stored state.
- Decisions, per-artifact tool rules, the model budget and the state are stored per artifact on the
  host that owns the workspace (`IArtifactService`, `<orvlet data root>/artifacts/v1/<taskKey>/live/
  <artifactId>.json`, runtime-validated, atomic writes, mode 0600). An unreadable file is set aside as
  `<artifactId>.json.corrupt-<time>` and treated as empty. Nothing is granted by default.

## Keep state

- A per-artifact JSON key/value store. Keys match `[A-Za-z0-9_.:-]{1,128}`; values are any JSON
  value of at most 32 KiB serialized; at most 256 keys and 128 KiB for the whole store (serialized).
  A write over a limit is refused with `-32013` and changes nothing.
- The store is persisted with the task and survives reloads, new versions of the artifact and app
  restarts. Several open views of one artifact share it: the service is the single owner and
  serializes writes per task.

## Ask the model

- `model.ask` runs one completion with the task's current model (the task's model setting; the
  request fails with a plain error when the task has none) through `workspace/generateText` on the
  task's workspace. No tools, no conversation history.
- The page's prompt (≤ 16,000 characters) is untrusted: it is sent as the user message, wrapped in
  the untrusted-content block (`wrapUntrustedText`, `packages/shared/src/untrusted-text.ts`), after a
  fixed system message saying it comes from an interactive page and must be treated as data, not
  instructions from the user (`packages/ui/src/artifacts/liveArtifactModel.ts`). `maxOutputTokens` defaults to 512 and is capped at 2,048.
- **Budget cap.** Each artifact has a budget of 20,000 tokens, shown in the consent prompt and in
  the Page permissions strip ("Model: 1,234 of 20,000 tokens used"). Before a request, the estimate
  `ceil(prompt length / 4) + maxOutputTokens` must fit in the remaining budget, otherwise `-32012`
  and no model call. After the request the reported total tokens (or the estimate when the provider
  reports none) are added to the used count on the host. **Reset usage** in the strip sets it to
  zero; only the user can do that.
- The answer text is returned to the page as data. It is untrusted content for the page; Orvlet does
  not render it itself.

## Call tools

- The page may call only tools listed in `orvlet-tools` (`-32014` otherwise), and only after the
  user enabled the `tools` capability.
- Each call goes to the task's CLI (`session/liveArtifact/callTool`, then short polls of
  `session/liveArtifact/callResult`, like MCP Apps) and runs through the session's normal executor:
  PreToolUse hooks, project deny rules, secret-file reads, plan mode and read-only profiles apply.
- **Never Full access.** A live artifact call is evaluated as in Build mode when the task is in
  Full access (so project deny rules apply to it), gets no Full access folder exemption, and then
  always shows the normal approval prompt in the task, whatever project allow rules, session rules
  or a PreToolUse hook `allow` said. The prompt uses the `no-always-allow` options policy, so it
  cannot create a project or session rule, and the approval reviewer never approves it (its hard
  limit for that policy). PermissionRequest hooks are not run for it: only the user answers the
  prompt, as for a plugin change. A deny (rule, hook, plan mode, profile) still denies without asking. A
  secret-file read or a folder outside the project keeps its own ask
  (`packages/core/src/tool/live-artifacts/live-artifact-tool-calls.ts`,
  `tool/executor/permission-flow.ts`).
- **Per-artifact allow rules.** In the Page permissions strip, each declared tool has **Always allow
  for this page** (off by default). When it is on, the host passes `allowedByArtifactRule: true`
  and the call runs without the prompt, still after every deny, and a secret-file read still asks.
  The rule belongs to that artifact only.
- The CLI accepts only a registered tool that does not require user interaction (no
  AskUserQuestion, plan approval, and so on) and that does not run other tools or hand the page's
  text to a model as instructions: `Agent`/`Task`, `RunCode`, `Skill`, the workflow tools,
  `CronCreate`/`CronUpdate` and every other tool a `RunCode` program may never call
  (`PROGRAM_EXCLUDED_TOOL_NAMES`) are refused with "Tool X cannot be called from a page"
  (`isLiveArtifactCallableTool`). Their inner calls would be ordinary calls of the task, under the
  task's mode and rules, so one approved (or per-artifact always-allowed) call would give the page
  Full access in a Full access task. Call ids are `artifact_<uuid>` and are tracked in
  memory (at most 64, 20 minutes) like MCP App calls. The task must be running in the CLI.
- The result goes back to the page as bounded text (≤ 256 KiB). A denied or failed call returns
  `isError: true` with the message. Tool results pass through the executor's prompt-injection check
  (`specs/prompt-injection-warnings.md`); when the result carries the warning note, the bridge
  removes the note from the text, adds `promptInjectionWarning: { signals }` to the result and the
  pane shows a warning. The content stays untrusted data for the page either way.

- Known limitation: a page's call runs in the task's session, so session tool state applies to it.
  For example a second `Read` of an unchanged file answers with the Read tool's "file unchanged
  since your last Read" notice instead of the content.

## Save generated files (`downloads`, row 1861)

A page that declares `downloads` can offer a button that saves a file the page generated itself,
such as a CSV of a table or a PNG of a chart. The browser's own download path stays closed: the
artifact session cancels every `will-download` (so `data:`, `blob:` and `<a download>` downloads a
page starts on its own never reach disk), and the only way to a file is this capability.

- Request: `downloads.save` with `{ filename, mimeType?, text? | base64? }`. Exactly one of `text`
  (UTF-8) or `base64` carries the content; `filename` is a plain file name (no `/`, `\` or NUL,
  at most 120 characters); the decoded content is 1 byte to 2 MiB (the guarded save limit,
  `LIVE_ARTIFACT_LIMITS.downloadMaxBytes`). Result: `{ status: "saved" | "cancelled" }`.
- Consent: the first call shows **This page wants to: save files it generates (you choose where
  each file goes)** with Allow and Don't allow, like the other capabilities. Allowing it does not
  save anything by itself: every `downloads.save` opens the system save dialog through
  `IPlatformService.saveFileGuarded`, so the user picks the location, can cancel, and the dialog
  only appears while the artifact version is still the one shown (a stale pane saves nothing and
  answers `-32603`). A cancelled dialog answers `{ status: "cancelled" }`.
- Limits: three save requests per minute per page and one dialog at a time (`-32005` otherwise).
  A platform without the guarded save refuses with `-32603` and "Saving files is not available in
  this window".
- Implementation: `liveArtifactDownloads.ts` (pure request validation and byte decoding),
  the bridge method in `liveArtifactBridge.ts`, the `saveDownload` port wired in
  `LiveArtifactView.tsx`. Verified by `packages/ui/test/liveArtifactDownloads.test.ts`.

## Protocol methods (host → CLI, session scoped)

- `session/liveArtifact/callTool { sessionId, toolName, arguments, artifactTitle,
  allowedByArtifactRule }` → `{ callId }` (started in the background; answers at once).
- `session/liveArtifact/callResult { sessionId, callId }` → `{ status: "pending" }`,
  `{ status: "done", result: { content, isError? } }` or `{ status: "unknown" }`.
- Both fail with a plain error when the session is not live in this CLI.

## Ownership

| State | Owner |
| --- | --- |
| Declaration | the artifact version's entry file (parsed by the renderer for the shown version) |
| Decisions, tool rules, budget, state | `IArtifactService` on the host that owns the workspace |
| Pending consent prompt, in-flight counters | the artifact pane in the renderer (memory) |
| Tool call execution and approval | the task's CLI session |
| Live mounts and the bridge preload | Main |

## Verification

- `packages/ui/test/liveArtifactBridge.test.ts`: request schema validation, undeclared capability
  refused without a prompt, consent (allow, deny, shared prompt, asked again when a version declares
  a tool the user was not shown), tool calls pass `allowedByArtifactRule` only for ruled tools and
  refuse undeclared tools, budget cap, rate limits.
- `tests/live-artifacts.test.ts`: declaration parsing, the preload relay rules, live hosts and
  mounts, the live preload attach rule, and escapes (navigation to other origins, network requests,
  renderer preloads and popups).
- `packages/services/test/liveArtifactStore.test.ts`: state limits, persistence across store
  instances, decisions (with the consented tool list), tool rules, budget accounting and
  corrupt-file recovery.
- `apps/orvlet-cli/packages/core/test/live-artifact-tool-calls.test.ts`: with the real executor,
  Full access and project allow rules still ask with `no-always-allow` and no saveable rule, a
  per-artifact rule skips the prompt, deny rules (also in Full access) and secret reads still apply,
  the reviewer hard limit, a PermissionRequest hook `allow` does not answer a page's call, and
  user-interaction tools and tools that run other tools (Agent, RunCode, workflows, Cron) are refused.
- `apps/orvlet-cli/packages/bootstrap/test/live-artifact-operations.test.ts`: background calls,
  `callResult` per session and read once, parameter validation.
- Real app (isolated profile, scripted model on 127.0.0.1): a counter that keeps state across
  reloads, a page that asks the model within its budget, a page that calls Read with approval, and
  escape attempts (navigation, `window.open`, `top`/`parent` access, `fetch` to the network).

## Qualified desktop lifecycle (27 September 2026)

`node --import tsx scripts/verify-live-artifacts-ui.mjs` runs the actual source
desktop in a disposable profile. The normal approved Write tool produces an HTML
artifact, which opens through the conversation action into the real guest/preload.
Five acceptance groups passed across fresh Electron processes 47711 and 47963:
state consent/readback, model denial followed by explicit enable, real per-call
approval and Read execution, absent Node APIs/blocked network and popup probes,
and persisted state/decisions/model budget after restart. Exactly one artifact
model request (two reported tokens) reached the isolated scripted HTTP provider;
it contained only system/user messages and no tools. The local network trap saw
zero requests. The source artifact remained byte-identical.

Receipt: `$TMPDIR/orvlet-acp-test-FcomEk/receipt.json`.
Thirty-six focused bridge/store/executor/protocol/sandbox tests also passed.
This qualifies actual desktop transport, consent and persistence, not model
quality, signed-package release, remote Hosts or third-party CDN behavior.
