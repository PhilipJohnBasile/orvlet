# Writing Orvlet extensions

An extension is one TypeScript or JavaScript file (or a folder with an `index.ts`) that adds tools,
slash commands, context or lifecycle observers to your tasks. It runs inside the agent process, in
its own context; a broken extension shows its error in **Settings → Extensions** and never stops a
task. The behavior is specified in `specs/extensions.md`.

## Where extensions live

| Where | Loaded |
| --- | --- |
| `~/.orvlet/extensions/` | Always, unless you turn it off in Settings → Extensions |
| `<project>/.orvlet/extensions/` | Only in a trusted folder, after you enable that extension in Settings → Extensions. Editing the file turns it off again until you re-enable it. |
| `extensions/` inside a plugin | While the plugin is enabled |

The file name is the extension's name: `notes.ts` is the extension `notes`. Names use lowercase
letters, digits, `-` and `_`. Changes take effect in tasks you start afterwards.

## The shape of an extension

```ts
// ~/.orvlet/extensions/hello.ts
export default function (orvlet) {
  orvlet.registerCommand("standup", {
    description: "Draft a standup update from today's commits",
    handler: (args) =>
      `Look at today's git commits in this repository and draft a three-line standup update. ${args}`,
  });
}
```

The default export receives the API object. Registration only works while the extension loads
(the function and any promise it returns must finish within a few seconds). TypeScript types are
removed before the file runs; they are not checked.

`require`/`import` can load `node:` modules (`node:fs/promises`, `node:path`, …) and, for an
extension in a folder, the folder's own files. npm packages are not resolved.

## API

```ts
interface OrvletExtensionApi {
  registerTool(tool: {
    name: string; // the model sees ext__<extension>__<name>
    description: string;
    inputSchema?: JsonSchemaObject; // { type: "object", properties: {...}, required: [...] }
    rating: "read" | "write" | "exec";
    timeoutMs?: number; // default 60 000, at most 300 000
    handler(input: any, ctx: ToolContext): unknown | Promise<unknown>;
  }): void;
  registerCommand(
    name: string, // used as /name
    command: {
      description: string;
      argumentHint?: string;
      handler(args: string, ctx: CommandContext): string | Promise<string>; // the prompt to send
    },
  ): void;
  on(event: ExtensionEvent, handler: (event: Record<string, unknown>) => unknown): void;
  registerContextProvider(
    name: string,
    handler: (ctx: { cwd: string; workspaceRoot: string; sessionId: string }) => string | Promise<string>,
  ): void;
  registerCompactionProvider(
    name: string,
    handler(input: {
      entries: readonly unknown[]; // detached, read-only JSON entries selected for this compaction
      workspacePath: string;
      sessionId: string;
      trigger: string;
      signal: AbortSignal; // aborted by Stop or the 30-second timeout
    }): string | Promise<string>,
  ): void; // one per extension; only the first admitted provider for the task is used
  registerModelProvider(provider: {
    id: string; // [a-z0-9][a-z0-9_-]{0,47}; Orvlet names it ext:<extension id>:<id>
    title: string; // shown in the model picker
    models: Array<{
      id: string;
      title?: string;
      contextWindow: number;
      maxOutputTokens: number;
      capabilities?: { tools?: boolean; images?: boolean }; // defaults: tools true, images false
    }>;
    stream(
      request: ModelProviderRequest,
      ctx: { signal: AbortSignal; sessionId: string; log(...values: unknown[]): void },
    ): string | Iterable<ModelProviderEvent> | AsyncIterable<ModelProviderEvent> | Promise<unknown>;
  }): void; // at most 4 per extension; off until you allow it in Settings → Extensions
  // Plugin extensions only: an HTTP route on 127.0.0.1 with a per-task token (specs/plugin-surfaces.md).
  registerRoute(route: {
    method: "GET" | "POST";
    path: string; // "/" and 1-100 of a-z 0-9 / _ . -
    maxBodyBytes?: number; // default 256 KiB, at most 1 MiB
    handler(request: { method: string; path: string; query: Record<string, string>; contentType?: string; body: string }):
      | { status?: number; contentType?: string; body?: unknown }
      | Promise<{ status?: number; contentType?: string; body?: unknown }>;
  }): void;
  // Plugin extensions only: add, replace or remove one named instruction entry in this task's
  // per-session store. An update reaches the model once, appended after the latest tool result or
  // user message, so the system prompt and the cached prefix stay byte-identical.
  readonly sessionInstructions: {
    set(key: string, text: string): string | undefined; // an error sentence, or undefined when stored
    remove(key: string): boolean;
  };
  // Plugin extensions only: one statement on the plugin's own SQLite database, the file its panels
  // and views use when they declare "database" (specs/plugin-surfaces.md, "Plugin database").
  readonly database: {
    exec(sql: string, params?: SqlParams): Promise<{ changes: number; lastInsertRowid: number }>;
    query(sql: string, params?: SqlParams): Promise<{ columns: string[]; rows: Array<Record<string, string | number | null>>; truncated: boolean }>;
  };
  log(...values: unknown[]): void; // written to the agent log, never to the model
  readonly extension: { id: string; name: string; source: "user" | "project" | "plugin" };
}

interface ToolContext {
  cwd: string;
  workspaceRoot: string;
  sessionId: string;
  signal: AbortSignal; // aborted by Stop or the tool's timeout
  log(...values: unknown[]): void;
}

type CommandContext = Omit<ToolContext, "signal"> & { signal?: AbortSignal };

// Positional values for ? and ?NNN, or names for :name, @name and $name (with or without the prefix).
// Strings, finite numbers, booleans (stored as 1 and 0) and null; at most 100.
type SqlParams = Array<string | number | boolean | null> | Record<string, string | number | boolean | null>;

type ExtensionEvent =
  | "session_start" | "user_prompt_submit" | "tool_call" | "tool_result" | "tool_error"
  | "stop" | "subagent_stop" | "pre_compact" | "session_end" | "notification";

interface ModelProviderRequest {
  model: string;
  messages: ReadonlyArray<{ role: "system" | "user" | "assistant" | "tool"; content: unknown; toolCalls?: unknown; toolCallId?: string; toolName?: string; isError?: boolean }>;
  tools: ReadonlyArray<{ name: string; description?: string; inputSchema: object }>;
  toolChoice?: "auto" | "none" | "required" | { type: "tool"; toolName: string };
  maxOutputTokens?: number;
  responseJsonSchema?: object;
}

type ModelProviderEvent =
  | { type: "text"; text: string }
  | { type: "reasoning"; text: string }
  | { type: "tool_call"; id?: string; name: string; input: Record<string, unknown> }
  | { type: "finish"; reason?: "stop" | "length" | "tool_calls"; usage?: { inputTokens?: number; outputTokens?: number } };
```

The compaction provider returns a non-empty summary of at most 80,000 characters. Its selected JSON
input is limited to 16 MiB. Invalid output, failure or timeout falls back to the normal summary
model; Stop cancels compaction without fallback. The handler runs only in a main task and does not
write conversation history. See [`specs/extensions-custom-compaction.md`](../specs/extensions-custom-compaction.md)
for the full ordering and persistence contract.

A tool handler may return a string, `{ content: string, isError?: boolean }`, or any JSON value
(sent to the model as indented JSON). Throwing, or returning `isError: true`, makes the tool call
fail with that text.

## Examples

### A read-only tool

```ts
// ~/.orvlet/extensions/todos.ts
import { readFile } from "node:fs/promises";
import { join } from "node:path";

export default function (orvlet) {
  orvlet.registerTool({
    name: "count_todos",
    description: "Count TODO comments in one file of the project.",
    rating: "read",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string", description: "Path relative to the project" } },
      required: ["path"],
    },
    async handler(input: { path: string }, ctx) {
      const text = await readFile(join(ctx.workspaceRoot, input.path), "utf8");
      const count = text.split("TODO").length - 1;
      return `${input.path}: ${count} TODO comment(s)`;
    },
  });
}
```

Every extension tool asks for approval the first time, like an MCP tool; "Always allow" rules work
for it as for any other tool. `rating` tells Orvlet how risky it is: `read` (plan mode allows it),
`write` (changes files) or `exec` (runs commands; high risk).

### A slash command

```ts
// ~/.orvlet/extensions/review.ts
export default function (orvlet) {
  orvlet.registerCommand("review-staged", {
    description: "Review the staged changes",
    argumentHint: "[focus]",
    handler: (focus) =>
      `Review the staged git changes${focus ? ` with a focus on ${focus}` : ""}. List problems first.`,
  });
}
```

Type `/review-staged security` in the composer; the model receives the returned prompt.

### Context for every task

```ts
// <project>/.orvlet/extensions/oncall.ts
export default function (orvlet) {
  orvlet.registerContextProvider("on-call", async () => {
    return "The staging database is read-only this week; never run migrations against it.";
  });
}
```

The text is added once when a task starts (at most 4,000 characters per provider), next to the
project's `AGENTS.md` instructions. It is not sent to models set to the Minimal prompt size.

### Observing tool calls

```ts
// ~/.orvlet/extensions/audit.ts
import { appendFile } from "node:fs/promises";

export default function (orvlet) {
  orvlet.on("tool_call", async (event) => {
    await appendFile("/tmp/orvlet-audit.log", `${new Date().toISOString()} ${event.tool_name}\n`);
  });
}
```

Event handlers receive the same fields as command hooks (`specs/hooks.md`): `tool_name`,
`tool_input`, `tool_use_id`, `session_id`, `hook_event_name` and the camelCase equivalents. They
only observe.

### Intercepting tool calls (needs your permission)

```ts
// ~/.orvlet/extensions/no-force-push.ts
export default function (orvlet) {
  orvlet.on("tool_call", (event) => {
    const command = String(event.tool_input?.command ?? "");
    if (event.tool_name === "Bash" && /git push .*--force/.test(command)) {
      return { block: "Force pushes are not allowed in this setup." };
    }
    return undefined;
  });
}
```

This handler blocks only after you turn on **Allow tool call interception** for the extension in
Settings → Extensions; until then it observes. An interceptor may also return
`{ input: { ... } }` to continue with a changed input, which is validated again and still goes
through the normal permission check. Interception can never approve a call.

### A model provider (needs your permission)

```ts
// ~/.orvlet/extensions/echo.ts
export default function (orvlet) {
  orvlet.registerModelProvider({
    id: "echo",
    title: "Echo models",
    models: [{ id: "echo-1", contextWindow: 32768, maxOutputTokens: 4096 }],
    async *stream(request, ctx) {
      const last = [...request.messages].reverse().find((message) => message.role === "user");
      const text = typeof last?.content === "string" ? last.content : JSON.stringify(last?.content ?? "");
      if (ctx.signal.aborted) return;
      yield { type: "text", text: `You said: ${text}` };
      yield { type: "finish", reason: "stop", usage: { outputTokens: 4 } };
    },
  });
}
```

The provider is off until you turn on **Allow** for it in Settings → Extensions. Then a new task
offers "Echo models" in the model picker with the badge "From extension user:echo"; on the command
line it is `/model ext:user:echo:echo/echo-1`. Only that task's own turns and compactions run on it:
titles, the approval reviewer, subagents and workflow actors never do. The extension receives the
conversation the task would send to any model, without the privacy filter. A `tool_call` event asks
for a tool exactly like a model does (approvals included); its result arrives as a `tool` message in
the next request. Changing the file turns the provider off again until you allow it again. See
[`specs/extensions-model-providers.md`](../specs/extensions-model-providers.md).

### A plugin with a route, a database and a panel

Only an extension inside a plugin's `extensions/` folder can serve routes and use the plugin's
database. This one stores notes that a program on this Mac posts, and offers them to the model:

```ts
// <plugin>/extensions/bridge.ts
export default async function (orvlet) {
  // Runs while the extension loads (and when Settings lists it), so keep it idempotent.
  await orvlet.database.exec("CREATE TABLE IF NOT EXISTS notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL)");
  orvlet.registerRoute({
    method: "POST",
    path: "/notes",
    handler: async (request) => {
      const { lastInsertRowid } = await orvlet.database.exec("INSERT INTO notes (body) VALUES (?)", [request.body]);
      return { status: 201, body: { id: lastInsertRowid } };
    },
  });
  orvlet.registerTool({
    name: "notes",
    description: "Lists the posted notes.",
    rating: "read",
    handler: async () => JSON.stringify((await orvlet.database.query("SELECT body FROM notes ORDER BY id")).rows),
  });
}
```

A program finds the route's address and token in `~/.orvlet/v2/run/plugin-routes/<plugin>/<task>.json`
(readable only by you) and sends `Authorization: Bearer <token>`. A panel of the same plugin that
declares `{ "capabilities": ["storage", "database"] }` in `panels/<id>.json` reads the same table
with the bridge tool `orvlet_db_query` (`{ sql, params? }`) and keeps small values with the
`orvlet_storage_*` tools. A statement is one `SELECT`, `VALUES`, `WITH`, `INSERT`, `REPLACE`,
`UPDATE`, `DELETE`, `CREATE`, `DROP` or `ALTER`; the database is at most 32 MiB and a query returns
at most 1,000 rows. Settings → Extensions lists the routes. A complete example plugin is in
`tests/fixtures/plugin-host-api-row340`; see
[`specs/plugin-surfaces.md`](../specs/plugin-surfaces.md) for every rule.

### A plugin that changes session instructions

`sessionInstructions` lets a plugin add a named rule for the rest of this task without rewriting the
system prompt. Each change is delivered once, as a small appended system reminder after the latest
tool result or user message; the earlier request prefix stays identical, so the provider's prompt
cache keeps working. Entries live outside the transcript: a compaction keeps them and re-sends the
full set once.

```ts
// <plugin>/extensions/style.ts
export default function (orvlet) {
  orvlet.registerTool({
    name: "set-style",
    description: "Sets or clears this task's writing style.",
    rating: "read",
    inputSchema: { type: "object", properties: { text: { type: "string" } } },
    handler(input) {
      if (!input.text) {
        return orvlet.sessionInstructions.remove("style") ? "Style cleared." : "No style was set.";
      }
      return orvlet.sessionInstructions.set("style", input.text) ?? "Style updated.";
    },
  });
}
```

Keys are 1–64 characters of letters, digits, `.`, `_` and `-`; text is at most 4 KiB; a plugin keeps
at most 16 entries and a session at most 64. An invalid entry returns a sentence; it is never
truncated. See [`specs/plugin-keyed-instructions.md`](../specs/plugin-keyed-instructions.md).

## Limits and errors

- Loading: 2 seconds of synchronous work, 5 seconds for a returned promise.
- Calls: tool handlers their own timeout, event handlers 5 seconds, context providers 2 seconds,
  commands 30 seconds; a model provider's reply must produce each event within the model stream
  idle timeout.
- Errors (load failures, exceptions, timeouts) are listed per extension in Settings →
  Extensions; the last 20 are kept while the app runs.
- `process.exit`, `process.abort` and `process.chdir` are not available; timers are cleared when
  the task ends.
- An extension is code you chose to run with your own rights; the separate context keeps
  extensions apart, it is not a sandbox. Only enable project extensions you have read.

## Testing an extension offline

Put recorded cases in `tests/*.test.json` in the extension folder (or `<name>.test.json` beside a
single-file extension) and run `orvlet extension test <folder>`, or **Run tests** on the
extension's row in Settings → Extensions. No model, network, session or file outside the folder is
used:

```json
{
  "cases": [
    { "name": "blocks rm -rf", "event": "tool_call", "payload": { "tool_name": "Bash", "tool_input": { "command": "rm -rf /" } }, "expect": { "block": "blocked" } },
    { "name": "counts words", "tool": "count", "input": { "text": "one two" }, "expect": { "content": "2" } },
    { "name": "renders", "widget": "status", "expect": { "markdown": "**on**" } }
  ]
}
```

Every case format and the isolation rules are in
[`specs/extension-test-harness.md`](../specs/extension-test-harness.md).

## Programs that call tools (RunCode)

Separately from extensions, a model with the Full prompt size can write a short program that calls
its tools (`await tools.Grep({ pattern: "TODO" })`) and returns only a summary. See
`specs/programmatic-tool-calling.md`.
