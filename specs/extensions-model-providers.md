# Extension model providers

## Goal

An enabled TypeScript or JavaScript extension (`specs/extensions.md`) can provide a **model
provider**: a set of models whose replies the extension produces itself, for example a bridge to a
model runtime Orvlet does not support, a scripted model for tests, or a local experiment. The user
can pick such a model for a task, and the task's turns run on it exactly like on any other model:
the core runtime builds the conversation, the executor runs the tool calls the model asks for, and
the session store keeps the history. The extension only turns a provider-neutral request into a
provider-neutral reply.

This is the "model providers from extensions" part of Pi's extension API. No code was copied.

An extension provider is **not** part of the Provider Registry (`specs/provider-neutral-models.md`):
it has no provider configuration, no stored credential, no endpoint, no privacy filter settings and
no role defaults. It exists only while the extension that registered it is loaded for a task.

## Registration

While its factory runs, an extension calls:

```ts
orvlet.registerModelProvider({
  id: "echo",                       // [a-z0-9][a-z0-9_-]{0,47}, unique within the extension
  title: "Echo models",             // 1–80 characters, shown in the model picker
  models: [                         // 1–32 models
    {
      id: "echo-1",                 // [A-Za-z0-9][A-Za-z0-9._:-]{0,127}
      title: "Echo 1",              // optional, 1–80 characters; default: the id
      contextWindow: 32768,         // integer 1,024–10,000,000
      maxOutputTokens: 4096,        // integer 1–1,000,000
      capabilities: { tools: true, images: false }, // optional; defaults: tools true, images false
    },
  ],
  stream(request, context) { /* see "Request" and "Reply" */ },
});
```

- At most 4 providers per extension; a repeated `id`, an invalid field or a missing `stream`
  function is a registration error (the extension fails to load, as for every other registration).
- Orvlet names the provider `ext:<extension id>:<provider id>`, for example `ext:user:echo:echo` or
  `ext:plugin:notes@local:bridge:echo`. A model selection is `ext:<extension id>:<provider id>` plus
  the model id; on the command line `/model ext:user:echo:echo/echo-1`.
- Extension models have no reasoning controls. Like configured models without them, each has the
  single reasoning level `default`, which is never sent to the extension.
- Only extensions loaded for a main task register providers that can run (subagents and workflow
  actors load no extensions, `specs/extensions.md` "Loading and isolation").

## Consent

A registered provider is **off** until the user allows it, per provider and per extension source.

- Settings → Extensions lists every provider a loading extension registers, under that extension:
  its title, its models and the sentence "Answers the turns of tasks you switch to its models. It
  receives everything those tasks send to a model: the conversation, tool results and file
  contents. The privacy filter does not apply." with a switch **Allow**.
- **Allow** stores the extension's current source SHA-256 (`specs/extensions.md`, the hash used for
  project extensions) in the extension's settings entry:
  `{ "modelProviders": { "<provider id>": { "approvedHash": "<sha256>" } } }` in
  `~/.orvlet/cli/extensions.json` on the machine that runs the agent. Turning it off removes the
  provider's entry. Other keys of the file are kept (`@orvlet/shared/extension-settings`).
- A grant counts only while the extension's source hash equals `approvedHash`. When the source
  changes, the provider is off again and Settings shows "Changed since you allowed it" until the user
  allows it again.
- A grant never loads an extension: the extension must also be enabled, trusted (project
  extensions) and allowed by the extension allowlist. **Allow** is refused for an extension that
  does not load ("Turn the extension on first; …") or no longer registers the provider; turning a
  grant off is always possible. An unreadable settings file grants nothing, and an invalid grant
  entry reads as absent without affecting the extension's other settings.
- The CLI has no grant switch. It reads the same settings file: without a stored grant, no extension
  model is offered.
- Grants are read when a task's extensions load, like every other extension setting: a task keeps
  the providers it started with. After a successful change in Settings → Extensions the desktop
  rebuilds the prewarmed new-task draft of that project, so the next new task sees the change. A task
  that started before a provider was allowed cannot use it ("… is not available in this task …").

## Where the models are offered

Choosing an extension model for a task is the user's consent for that task. Nothing uses it
implicitly.

- **Desktop composer model picker** of the project's tasks: after the configured providers, one
  group per allowed provider of the project's extensions, labeled with the provider's title and the
  badge "From extension <extension id>". The renderer reads the providers through
  `extensions/list` (`modelProviders` with `allowed: true`) on the host that runs the workspace and
  adds them to the composer's model selection view (`withExtensionModelProviders`); the Host's
  model selection service and Provider Registry are unchanged. The task's **Regenerate with…** menu
  uses the same view, so a turn can be regenerated on an extension model.
- **CLI and protocol**: `listModels()` and `/model` list the allowed extension models of the task
  after the registry's models, with the description "From extension <extension id>";
  `setModel("ext:…/<model>")` selects one.
- **Not offered**: Settings → Models, default models by role (approval reviewer, shell policy,
  advisor, titles), subagent and workflow model choices, automations and rooms read the Host's model
  selection service, which never lists extension providers. In the composer, the task's advisor and
  task routing pickers and the models `/moa` and `/review` accept leave extension models out.

## What runs on an extension model

Only the task's own agent steps and its context compactions:

- a request whose invocation context says `modelRequestSessionType: "main"` and either
  `modelCall.operation: "agent_step"` with `actorKind: "main"`, or
  `modelCall.operation: "context_compaction"`.
- Every other request is refused before the extension is called, with the model error "Extension
  model providers answer only the task's own turns and compactions." This covers session titles,
  memory extraction, web fetch and search processing, goal verification, the advisor, the approval
  reviewer and the shell policy reviewer (both fall back to asking the user, their normal failure
  path), subagents that inherit the task's model and workflow actors.
- The refusal and every failure are ordinary model errors: there is no fallback model and no retry
  on the extension (an extension model has no fallback models).

## Request

`stream(request, context)` receives a detached, deeply frozen JSON copy:

| Field | Meaning |
| --- | --- |
| `model` | The model id. |
| `messages` | The provider-neutral messages the model would receive (`role`: `system`, `user`, `assistant` or `tool`; `content` as a string or blocks `text`, `reasoning`, `image` (only for a model with `images`), `video`, `file`, `resource_link`; `toolCalls`, `toolCallId`, `toolName`, `isError`). Internal attachment references (`source`), cache hints and provider metadata are removed. |
| `tools` | `[{ name, description, inputSchema }]` of the tools offered this step (provider-native tools are not offered). Empty for a model with `tools: false`. |
| `toolChoice` | `"auto"`, `"none"`, `"required"` or `{ type: "tool", toolName }` when set. |
| `maxOutputTokens` | The output budget of the request, when set. |
| `responseJsonSchema` | A requested JSON schema for the reply, when set. |

`context` is `{ signal, sessionId, log }`: `signal` is aborted when the reply ends before it
completes (Stop, the idle timeout, an invalid event, the task closing); `log(...)` writes to the
extension log.

- No data rule of the runtime is loosened: secret file reads stay excluded and untrusted-content
  marking stays on every block, because the messages are the ones the core runtime built for the
  model. The privacy filter is a per-provider setting of configured providers
  (`specs/privacy-filter.md`); an extension provider has none, so the filter does not apply, which
  the consent sentence says.
- The provider gets no tools to run, no approvals, no credentials and no session store access.

## Reply

`stream` returns (or resolves to) an async iterable or iterable of events, or a string (the whole
reply as text). Every event is validated at runtime and treated as untrusted model output:

| Event | Fields |
| --- | --- |
| `{ type: "text", text }` | Reply text (at most 1,048,576 characters per event). |
| `{ type: "reasoning", text }` | Reasoning text shown as the model's thinking (at most 1,048,576 characters per event). |
| `{ type: "tool_call", id?, name, input }` | A tool call: `name` 1–128 characters, `input` a JSON object of at most 1,048,576 characters as JSON, `id` 1–200 characters and unique within the reply (default: a generated id). |
| `{ type: "finish", reason?, usage? }` | `reason`: `stop`, `length` or `tool_calls`; `usage`: `{ inputTokens?, outputTokens? }` (non-negative integers). Events after `finish` are ignored. |

- Every event is an object with exactly the fields above; anything else is invalid.
- Totals: at most 4,194,304 characters of text and reasoning and 128 tool calls per reply.
- Without `finish` the reply ends when the iterable ends; the reason is `tool_calls` when it made
  tool calls, otherwise `stop`.
- An unknown or invalid event, an exceeded limit, a thrown error or a rejected promise ends the
  reply with the model error "The extension model provider <provider id> failed: <reason>"; the
  failure is recorded in the extension's error log (phase `model`) and shown in Settings →
  Extensions. The turn's error never reads like a transient transport failure (words such as
  "timeout" are rephrased), so the runtime does not retry the extension; the full reason stays in
  the error log.
- Tool calls go through the executor exactly like any model's: offered-tool gate, input validation,
  hooks, approvals, sandbox and result budget. A call of a tool that was not offered is refused there.
- **Bounds**: each step of the iterable (and the first) must arrive within the task's model stream
  idle timeout (`modelStream.idleTimeoutMs`), otherwise the reply fails with "… did not answer
  within <n> seconds". The synchronous part of every call into the extension is bounded by the
  extension call wrapper. Stop aborts `context.signal`, asks the iterable to `return()` and ends the
  reply as cancelled.

## Logging

One line per request: extension id, provider id, task (session) id, duration and outcome
(`completed`, `failed`, `cancelled` or `refused`). Never request or reply content.

## Ownership

- `apps/orvlet-cli/packages/bootstrap/src/extensions/registrations.ts`: `registerModelProvider` and
  its validation.
- `apps/orvlet-cli/packages/bootstrap/src/extensions/model-providers.ts`: the provider handles of a
  task's extension session and the `Model` that adapts the stream (idle timeout, cancellation, the
  invocation gate, logging); `model-provider-reply.ts`: the request copy, event validation, limits
  and the mapping to the runtime's stream events.
- `apps/orvlet-cli/packages/bootstrap/src/extensions/host.ts` and `selection.ts`: which providers a
  task offers (grant and hash checked when the task's extensions load).
- `apps/orvlet-cli/packages/bootstrap/src/app/extension-model-selection.ts`: the session facade's
  extension branch (`listModels`, `getModelOption`, `setModel`, reasoning level) and the model
  factory that routes `ext:` selections to the extension session before the Provider Registry.
- `packages/shared/src/orvlet-protocol/extensions.ts`: the provider id format, `modelProviders` in
  `extensions/list` and `modelProviderGrant` in `extensions/update`, runtime-validated on both sides.
- `packages/shared/src/extension-settings.ts`: the `modelProviders` grant entries.
- `packages/ui/src/settings/ExtensionsSection.tsx`: the **Allow** switches.
- `packages/ui/src/lib/extensionModelSelection.ts`, `packages/ui/src/hooks/useExtensionModelProviders.ts`
  and `packages/ui/src/v4/composer/useDraftConfigControl.ts`: the composer's model picker entries;
  `packages/ui/src/lib/modelSelectionGroups.ts`: the group with the "From extension" badge.

## Verification

- `apps/orvlet-cli/packages/bootstrap/test/extensions.test.ts`: registration and its validation, the
  provider is off without a grant, allowed with a matching hash, off again when the source changes,
  listed for Settings with `allowed` and `changed`, a reply with text, reasoning, a tool call and
  usage, the request copy (frozen, no internal fields, tools), invalid events and limits, a thrown
  error, the idle timeout, Stop, and the invocation gate (titles, subagents, workflow actors and the
  approval reviewer are refused without calling the extension).
- `apps/orvlet-cli/packages/bootstrap/test/extension-model-provider-turn.test.ts`: a real app in an
  isolated home with an extension and a stored grant: the extension model is listed, selected with
  `setModel`, answers a turn, makes a tool call that the executor runs after the approval broker
  allowed it and receives the tool result in the next step; the configured model server receives no
  turn request; without the grant the model is not listed and selecting it fails.
- `apps/orvlet-cli/packages/bootstrap/test/extension-model-provider-v4.test.ts`: the desktop's
  protocol (a fake Local Host driving the real protocol agent): a task created with the extension
  model in its draft configuration answers `sendText` from the extension, `switchModelConfig`
  switches to the configured model and back, and a provider that is not allowed is refused
  (`provider.notInRegistry`).
- `packages/ui/test/extensionModelSelection.test.tsx`: the composer view gains one provider group
  per allowed provider with the "From extension" badge, an extension selection becomes the effective
  selection only while its provider is offered, the submission config accepts it with the `default`
  reasoning level, the advisor, routing, `/moa` and `/review` lists leave it out, the real draft
  control offers and submits it, and the real Settings section shows the provider, what it receives
  and the **Allow** switch that sends `modelProviderGrant`.
- Real app (`tests/fixtures/extension-model-provider-real-app.row168.mjs`, real Electron in an isolated HOME,
  scripted loopback model used only for titles): the extension's provider starts off in Settings →
  Extensions; the user turns on its Allow switch; the composer lists "Loop 1" under "Loop models"
  (From extension user:scripted), selects it and sends a message; the extension answers, calls its read
  tool after approval and receives the tool result in its next step; the loopback model receives no turn
  request. Receipt: `docs/parity-workstreams/receipts/partial-desktop/evidence-168-model-providers/`.
