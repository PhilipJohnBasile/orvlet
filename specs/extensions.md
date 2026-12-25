# Extensions

## Goal

A user who wants a small custom tool, slash command, context line or lifecycle observer can write
it as a TypeScript or JavaScript file instead of building an MCP server or a plugin. Extensions run
inside the agent process, but a failing extension never breaks a task, and an extension gets no
permission the user has not given: its tools are approved like MCP tools and it can only observe
tool calls unless the user explicitly lets it intercept them.

The author guide with examples is `docs/extensions.md`.

## Sources

| Source | Where | Loaded when |
| --- | --- | --- |
| User | `~/.orvlet/extensions/` on the machine that runs the agent | Enabled by default |
| Project | `<project>/.orvlet/extensions/` | The folder is trusted **and** the user enabled that file in Settings → Extensions |
| Plugin | `extensions/` inside an enabled plugin's root | Enabled by default while the plugin is enabled |

- An extension is a file `<name>.ts`, `<name>.mts`, `<name>.js` or `<name>.mjs`, or a folder
  `<name>/` with `index.ts` or `index.js`. `<name>` must match `[a-z0-9][a-z0-9_-]{0,47}`
  (case-insensitive, compared lowercase); other entries are listed with an error and not loaded.
- Its id is `user:<name>`, `project:<name>` or `plugin:<plugin id>:<name>`.
- Plugin extension paths are contained in the plugin root after `realpath`
  (`specs/plugin-sources.md`); a link that leaves the plugin is reported and not loaded.
- **Project trust.** Project extensions never load in a folder that is untrusted or undecided
  (`specs/tool-approvals.md` "Folder trust"; unlike hooks there is no pre-migration exception).
  In a trusted folder each project extension is still off until the user enables it in Settings →
  Extensions. Enabling records the SHA-256 of the extension's source (for a folder, of every
  source file in it); when the source changes, the extension is off again and Settings shows
  "Changed since you enabled it".
- A project and a user extension with the same name are both loaded (their ids differ); their
  tools and commands must not collide (below).
- The extension allowlist (`specs/extension-allowlist.md`) can refuse an extension that would
  otherwise load: it is not loaded, its status is `blocked` ("Blocked by the extension allowlist")
  and Settings shows the reason.

## Settings file

`~/.orvlet/cli/extensions.json` on the machine that runs the agent, defined with runtime validation
in `@orvlet/shared/extension-settings`:

```json
{ "version": 1, "extensions": { "<id>": { "enabled": true, "allowToolInterception": false, "approvedHash": "<sha256>", "modelProviders": { "<provider id>": { "approvedHash": "<sha256>" } } } } }
```

- A missing entry means the default: user and plugin extensions enabled, project extensions off,
  interception off, no model provider allowed.
- `modelProviders` holds the user's **Allow** of each model provider the extension registers, pinned
  to the extension's source hash ([`specs/extensions-model-providers.md`](extensions-model-providers.md),
  "Consent").
- The file is written atomically with mode 0600. An unreadable or invalid file loads no project
  extension and allows no interception (user and plugin extensions keep their default), is not
  overwritten silently, and Settings reports it. Unknown keys and entries are kept when the file is
  written.
- Changes apply to tasks started afterwards. A running task keeps the extensions it started with.

## Loading and isolation

- Loading happens in the agent process when a main task's runtime is created. Subagents and
  workflow actors get no extension tools, handlers or context. Each extension is loaded
  into its own V8 context (`node:vm`) with its own globals; TypeScript is transpiled to CommonJS
  (types are removed, not checked). Inside, `require` resolves only `node:` built-in modules and
  files inside the extension's own folder; `module`, `exports`, `console` (writes to the
  extension's log) and the standard globals of the process are available (`process` without
  `exit`, `abort` and `chdir`; timers that are cleared when the task ends). The context is not a
  security boundary: an enabled extension is code the user chose to run, with the user's rights.
  Isolation here means that one extension cannot break another or the runtime.
- The module's default export (or `module.exports`) must be a function; it is called with the
  extension API (below). Loading is bounded: evaluating the file and running the function
  synchronously may take at most 2 seconds, and a returned promise must settle within 5 seconds.
- Every call into an extension is wrapped: an exception or a rejected promise is caught, recorded
  as an error of that extension and never propagates into the runtime. Each call has a timeout
  (tool handler: the tool's timeout, at most 5 minutes; event handler 5 seconds; context provider
  2 seconds; command 30 seconds).
- The last 20 errors of each extension (time, phase, message) are kept in memory by the agent
  process and shown in Settings → Extensions.
- An exception thrown in an extension's timer callback is caught. An unhandled rejection or uncaught
  exception that reaches the process is claimed for an extension when the promise was created in
  the extension's context (its own async functions and `fetch`) or the error's stack names one of
  its files; it is then recorded instead of ending the agent process
  (`@orvlet/shared/process-error-containment`, consulted by the CLI's process error boundary). An
  error that starts in a Node API called by an extension and never passes through the extension's
  own code cannot be attributed and is handled like any other fatal process error; so is a
  synchronous endless loop that starts after an `await` (the vm timeout only bounds the synchronous
  part of each call).
- An extension that fails to load contributes nothing; the others load normally.

## The API

The default export receives `orvlet`:

- `orvlet.registerTool({ name, description, inputSchema, rating, handler, timeoutMs? })`
  - `name` matches `[a-zA-Z][a-zA-Z0-9_-]{0,63}`. The model sees the tool as
    `ext__<extension name>__<name>`. A name that collides with another tool is an error of the
    later extension.
  - `inputSchema` is a JSON Schema object (`type: "object"`).
  - `rating` is `"read"`, `"write"` or `"exec"`. Extension tools are approved like MCP tools:
    they ask unless a rule allows them. `read` is low risk and read-only (plan mode allows it),
    `write` is medium risk with workspace side effects, `exec` is high risk with system side
    effects (never allowed by plan mode; high risk always asks unless the mode auto-approves high
    risk). The rating is the author's claim, shown in Settings; it cannot lower an approval
    below "asks".
  - `handler(input, ctx)` returns a string, or `{ content: string, isError?: boolean, display? }`,
    or any JSON value (sent as indented JSON). `ctx` has `cwd`, `workspaceRoot`, `sessionId`,
    `signal` (aborted by Stop or timeout) and `log(...)`.
  - **Result display** (a result renderer for people, not the model): `display` is either
    `{ markdown: string }` (at most 50,000 characters, rendered by the same Markdown renderer as model
    text, so raw HTML is not executed) or `{ table: { columns: string[], rows: unknown[][] } }`
    (1–20 columns, at most 200 rows, every row as long as `columns`, each cell shown as plain text of
    at most 1,000 characters; objects are shown as JSON). The tool card shows it under the result,
    labeled "Shown by extension <id>". The model receives only `content`. A malformed or oversized
    display is dropped as a whole (never cut into a different table) and the result is unchanged;
    an error result has no display. The CLI shows `content` only.
  - The executor runs extension tools like every other tool: offered-tool gate, hooks, approvals,
    result budget. They are offered in Full and Compact (a capability the user turned on, like MCP
    tools), not in Minimal, and they are deferrable by tool search like MCP tools.
- `orvlet.registerCommand(name, { description, argumentHint?, handler })`
  - `name` matches `[a-z0-9][a-z0-9_-]{0,47}`; it is used as `/<name>`. Built-in and reserved
    command names and names already taken by custom or plugin commands are errors.
  - `handler(args, ctx)` returns the prompt text to send to the model (a string); the transcript
    shows what the user typed. An empty result, a failure or a timeout sends nothing and reports
    "/name failed: …" (or "returned no prompt"). The command appears in the `/` menu with source
    "custom". Built-in and custom (including plugin) commands keep their names: a colliding
    extension command is not added.
- `orvlet.on(event, handler)` with `event` one of `session_start`, `user_prompt_submit`,
  `tool_call` (PreToolUse), `tool_result` (PostToolUse), `tool_error` (PostToolUseFailure),
  `stop`, `subagent_stop`, `pre_compact`, `session_end`, `notification`. The handler receives the
  same fields a command hook receives on stdin (`specs/hooks.md` "Input"), as an object.
  - Handlers observe only: they run after the event, their return value is ignored and they never
    delay the task by more than their own start.
  - Exception: when the user turned on **Allow tool call interception** for the extension, a
    `tool_call` handler runs before the tool (like a `PreToolUse` hook) and may return
    `{ block: "<reason>" }` (the call is denied with that reason) or `{ input: {...} }` (the call
    continues with that input, which is validated again). Anything else is ignored. Interception
    never grants a permission: a changed input still goes through the normal permission check.
  - Extension handlers run after the configured hooks of the same event.
- `orvlet.registerContextProvider(name, handler)`
  - `handler({ cwd, workspaceRoot, sessionId })` returns a string. It is called once when the
    task's context is built (like `AGENTS.md`), never per step, so the prompt prefix stays stable.
  - Each provider's text is cut to 4,000 characters, all providers together to 12,000; the text
    is added to the user-context message under "Extension context", in load order, with the
    extension id as heading. In Minimal no extension context is sent.
- `orvlet.registerCompactionProvider(name, handler)` — one provider per extension. The first
  admitted provider in extension load order is used for main-task context compaction; later
  providers are recorded as collisions. The handler receives a detached, deeply read-only JSON
  copy of the selected entries, `{ workspacePath, sessionId, trigger, signal }`, and has 30 seconds
  to return a non-empty summary of at most 80,000 characters. Failures and invalid output use the
  normal summary model; Stop cancels compaction without fallback. See
  [`specs/extensions-custom-compaction.md`](extensions-custom-compaction.md) for the full behavior.
- `orvlet.registerModelProvider({ id, title, models, stream })` — **Model providers**: models whose
  replies the extension produces (at most 4 providers per extension, 32 models each). Orvlet names a
  provider `ext:<extension id>:<id>`. A provider is off until the user allows it in Settings →
  Extensions (pinned to the extension's source hash); an allowed provider's models appear in the
  task's model picker with the badge "From extension <id>", and only the task's own agent steps and
  compactions run on them. The request is a frozen JSON copy of the provider-neutral messages and
  offered tools; the reply is a validated stream of `text`, `reasoning`, `tool_call` and `finish`
  events, and its tool calls go through the executor like any model's. See
  [`specs/extensions-model-providers.md`](extensions-model-providers.md) for the full behavior.
- `orvlet.registerWidget(name, handler)` — **Widgets**: a small status view for people. At most 4 per
  extension; names follow the provider name rules. `handler({ cwd, workspaceRoot, log })` returns a
  Markdown string or `{ title?, markdown }` (at most 4,000 characters; the title at most 100). The
  task status bar's **Extension widgets** item (`specs/status-bar.md`) asks the host that runs the
  workspace (`extensions/widgets`, runtime-validated) to load the workspace's extensions with the
  same selection rules as a task, render every widget once with a 5-second timeout, and dispose
  them. It does so when the task opens and after each completed turn; the item is hidden when there
  are no widgets, shows the title (or "N extension widgets"), and opens a popover with each widget's
  Markdown (same renderer as model text) and the extension id. A failure, timeout, missing or
  oversized result shows that widget's error and is recorded in the extension's error log. Widgets
  never reach the model and run no tool.
- `orvlet.registerRoute({ method, path, handler, maxBodyBytes? })` — plugin extensions only: an HTTP
  route on `127.0.0.1`, token-authenticated and size-limited, with no access to tasks, tools or
  credentials (`specs/plugin-surfaces.md`, "HTTP routes").
- `orvlet.sessionInstructions.set(key, text)` and `orvlet.sessionInstructions.remove(key)` — plugin
  extensions only: add, replace or remove one named instruction entry in the task's per-session
  store (`specs/plugin-keyed-instructions.md`). `set` returns an error sentence for an invalid or
  over-limit entry and undefined when stored; `remove` returns whether the key existed. Entries are
  scoped to the plugin, never change the system prompt, and reach the model as one appended update
  at the next step boundary. A call made while no task is running is refused with "The task session
  is not running."; a user or project extension is refused with "Only an extension from a plugin can
  set session instructions.".
- `orvlet.database.exec(sql, params?)` and `orvlet.database.query(sql, params?)` — plugin extensions
  only: one statement on the plugin's own SQLite database, the same file the plugin's panels and
  views use when they declare `database`. `exec` resolves to `{ changes, lastInsertRowid }`, `query`
  to `{ columns, rows, truncated }`; the statement rules and limits are those of
  `specs/plugin-surfaces.md`, "Plugin database". The statement runs in a helper process of the agent
  (stopped after 5 seconds), so it never blocks the task; a user or project extension's call is
  rejected ("Only extensions from a plugin have a plugin database.").
  It may be called while the extension loads (for example to create its tables) and from any of its
  handlers, including routes. Settings' listing runs the load function too, so statements made while
  loading should be idempotent (`CREATE TABLE IF NOT EXISTS`).
- `orvlet.log(...)` writes to the extension's log (the agent log with the extension id; never to
  the model).

## Settings → Extensions

Section id `extensions` in the Agent capabilities group, after Hooks. For the active project it
lists every discovered extension with source, path, status (Loaded, Off, Failed, Needs folder
trust, Needs enabling, Changed since you enabled it), what it registered (tools with rating,
commands, events, context providers, and for a plugin extension its HTTP routes as "HTTP routes on
127.0.0.1 (token required): GET /status, POST /notes") and its recent errors, with:

- **Enabled** (per extension; for project extensions enabling records the source hash);
- **Allow tool call interception** (per extension, off by default, with the warning "Lets this
  extension block or change tool calls before they run.");
- **Allow** per model provider the extension registers (off by default, with what the provider
  receives; "Changed since you allowed it" after a source change), see
  [`specs/extensions-model-providers.md`](extensions-model-providers.md);
- **Reload** (re-reads the list).

After a successful change the desktop rebuilds the prewarmed new-task draft of the project, so the
next new task starts with the change.

The page reads and writes through `extensions/list` and `extensions/update` on the host that runs
the workspace (routed like `permissions/rules/get`), runtime-validated on both sides
(`packages/shared/src/orvlet-protocol/extensions.ts`). Listing loads each extension in a scratch
context to report what it registers; it runs no handler.

Each row also has **Run tests**, which runs the extension's recorded test cases offline through
`extensions/test` (`specs/extension-test-harness.md`).

## Remote and CLI

Extensions load wherever the agent runs; for a remote workspace that is the remote host, with its
own `~/.orvlet/extensions` and settings file. The CLI loads the same sources.

## Tests

- `apps/orvlet-cli/packages/bootstrap/test/extensions.test.ts`: discovery (names, sources,
  folders), project trust and enabling by hash, loading TypeScript, `require` limits, load
  timeout, a throwing extension does not affect the others, tool registration and approval
  metadata, commands, events observe-only versus interception, context provider caps, error log,
  settings file validation, model provider registration, grants and replies.
- `apps/orvlet-cli/packages/bootstrap/test/plugin-database-row340.test.ts`: `orvlet.database` for a
  plugin extension (the Host's file, statement rules), refused for a user extension, a route that
  stores what it receives, and the routes in the listing.
- `apps/orvlet-cli/packages/bootstrap/test/extension-model-provider-turn.test.ts`: an allowed
  extension model selected in a real app answers a turn and makes a tool call.
- `apps/orvlet-cli/packages/core/test/extension-runtime.test.ts`: extension tools through the
  executor (approval, offered gate), hook composition, context section.
- `apps/orvlet-cli/packages/core/test/keyed-instructions.row2694.test.ts` and
  `apps/orvlet-cli/packages/bootstrap/test/plugin-keyed-instructions.row2694.test.ts`: the keyed
  instruction store and formatter, a plugin extension adding/updating/removing entries through
  `orvlet.sessionInstructions`, and a real loopback provider run proving the appended update and
  the unchanged system prefix.
