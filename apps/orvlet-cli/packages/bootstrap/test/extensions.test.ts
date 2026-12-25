// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/extensions.test.ts
// Extensions (specs/extensions.md): discovery, project trust and enabling by source hash, loading
// TypeScript in an isolated context, require limits, load and call timeouts, error isolation,
// registrations mapped to the runtime port, observe-only events versus interception, context caps,
// custom compaction providers, settings file validation, process error containment and model
// providers (specs/extensions-model-providers.md).
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  HookEventName,
  runWithModelInvocationContext,
  type HookInput,
  type Model,
  type ModelEvent,
  type ModelRequest,
} from "@orvlet/contracts";
import { collectExtensionContext, composeExtensionHookRunner } from "@orvlet/core";
import { containProcessError } from "@orvlet/shared/process-error-containment";
import {
  EXTENSION_MODEL_REFUSED_MESSAGE,
  findWorkspaceExtension,
  isExtensionModelInvocationAllowed,
  listWorkspaceExtensions,
  loadSessionExtensions,
  readExtensionErrors,
  updateExtensionSettings,
  resolveExtensionPaths,
} from "../src/extensions/index.ts";
import { discoverExtensionCandidates } from "../src/extensions/discovery.ts";
import { updateExtensionOp } from "../src/orvlet-protocol/extensions.ts";

interface Fixture {
  home: string;
  project: string;
  env: NodeJS.ProcessEnv;
  userDir: string;
  projectDir: string;
  cleanup(): Promise<void>;
}

async function fixture(): Promise<Fixture> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-ext-test-")));
  const home = join(root, "home");
  const project = join(root, "project");
  const userDir = join(home, ".orvlet", "extensions");
  const projectDir = join(project, ".orvlet", "extensions");
  await mkdir(userDir, { recursive: true });
  await mkdir(projectDir, { recursive: true });
  return {
    home,
    project,
    env: { HOME: home },
    userDir,
    projectDir,
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}

async function trustFolder(f: Fixture, decision: "trusted" | "untrusted" = "trusted") {
  const path = join(f.home, ".orvlet", "cli", "folder-trust.json");
  await mkdir(join(f.home, ".orvlet", "cli"), { recursive: true });
  await writeFile(
    path,
    JSON.stringify({ version: 1, migrated: true, folders: { [f.project]: { decision, decidedAt: 1, source: "settings" } } }),
  );
}

function session(f: Fixture, extra: { sessionId?: string } = {}) {
  return loadSessionExtensions({
    env: f.env,
    workspacePath: f.project,
    plugins: [],
    sessionId: extra.sessionId ?? "session-1",
  });
}

const HELLO = `
import { join } from "node:path";
interface GreetInput { name: string }
export default function (orvlet: any) {
  orvlet.registerTool({
    name: "greet",
    description: "Greets someone.",
    rating: "read",
    inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
    handler: async (input: GreetInput, ctx: any) => "Hello, " + input.name + " from " + ctx.cwd,
  });
  orvlet.registerCommand("shout", {
    description: "Asks the model to shout.",
    handler: (args: string) => "Please answer in capital letters: " + args,
  });
  orvlet.registerContextProvider("notes", () => "Project codename: " + join("blue", "bird"));
  orvlet.on("session_start", () => undefined);
}
`;

test("discovery finds files and folders, rejects bad names and ignores other files", async () => {
  const f = await fixture();
  try {
    await writeFile(join(f.userDir, "hello.ts"), HELLO);
    await writeFile(join(f.userDir, "Bad Name.ts"), "export default () => {}");
    await writeFile(join(f.userDir, "README.md"), "# notes");
    await writeFile(join(f.userDir, ".hidden.ts"), "export default () => {}");
    await mkdir(join(f.userDir, "multi"));
    await writeFile(join(f.userDir, "multi", "index.ts"), "export default () => {}");
    const candidates = await discoverExtensionCandidates({ userDirectory: f.userDir, plugins: [] });
    const summary = candidates.map((c) => [c.id, c.error ? "error" : "ok"]);
    assert.deepEqual(summary, [
      ["user:bad name", "error"],
      ["user:hello", "ok"],
      ["user:multi", "ok"],
    ]);
  } finally {
    await f.cleanup();
  }
});

test("a TypeScript user extension registers a tool, a command, a context provider and an event", async () => {
  const f = await fixture();
  try {
    await writeFile(join(f.userDir, "hello.ts"), HELLO);
    const loaded = await session(f);
    const [tool] = loaded.port.tools();
    assert.equal(tool?.modelName, "ext__hello__greet");
    assert.equal(tool?.rating, "read");
    const result = await tool!.invoke({ name: "Ada" }, {
      cwd: f.project,
      workspaceRoot: f.project,
      sessionId: "session-1",
      signal: new AbortController().signal,
    });
    assert.deepEqual(result, { isError: false, content: `Hello, Ada from ${f.project}` });
    assert.equal(await loaded.resolveCommand("/shout hi there"), "Please answer in capital letters: hi there");
    assert.equal(await loaded.resolveCommand("/unknown"), undefined);
    assert.deepEqual(loaded.commands().map((c) => c.name), ["shout"]);
    const context = await collectExtensionContext(loaded.port, { cwd: f.project, workspaceRoot: f.project, sessionId: "s" });
    assert.match(context ?? "", /## user:hello \(notes\)\nProject codename: blue\/bird/u);
    assert.deepEqual(loaded.port.eventHandlers().map((h) => [h.event, h.intercept]), [["session_start", false]]);
    loaded.dispose();
  } finally {
    await f.cleanup();
  }
});

test("the first compaction provider receives a detached frozen JSON snapshot and later providers collide", async () => {
  const f = await fixture();
  try {
    await writeFile(
      join(f.userDir, "compaction-fixture-a.ts"),
      `export default (o: any) => o.registerCompactionProvider("first", (input: any) => {
        if (!Object.isFrozen(input.entries) || !Object.isFrozen(input.entries[0]) || !Object.isFrozen(input.entries[0].message)) {
          throw new Error("entries were not frozen");
        }
        try { input.entries[0].message.content = "changed"; } catch {}
        return [input.workspacePath, input.sessionId, input.trigger, input.entries[0].message.content].join("|");
      });`,
    );
    await writeFile(
      join(f.userDir, "compaction-fixture-b.ts"),
      'export default (o: any) => o.registerCompactionProvider("second", () => "wrong provider");',
    );
    const loaded = await session(f);
    const providers = loaded.port.compactionProviders();
    assert.equal(providers.length, 1);
    const entries = [{ message: { role: "user", content: "selected" } }];
    const controller = new AbortController();
    const result = await providers[0]!.invoke({
      entries,
      workspacePath: f.project,
      sessionId: "session-compact",
      trigger: "manual",
      signal: controller.signal,
    });
    assert.deepEqual(result, { ok: true, summary: `${f.project}|session-compact|manual|selected` });
    assert.equal(entries[0]!.message.content, "selected");
    assert.equal(readExtensionErrors("user:compaction-fixture-b").at(-1)?.phase, "compaction");
    loaded.dispose();
  } finally {
    await f.cleanup();
  }
});

test("invalid compaction output is recorded and Stop aborts the extension signal", async () => {
  const f = await fixture();
  try {
    await writeFile(
      join(f.userDir, "compaction-invalid-fixture.ts"),
      `export default (o: any) => o.registerCompactionProvider("invalid", () => "   ");`,
    );
    const loaded = await session(f);
    const [invalidProvider] = loaded.port.compactionProviders();
    const base = {
      entries: [{ message: { role: "user", content: "selected" } }],
      workspacePath: f.project,
      sessionId: "session-compact",
      trigger: "manual",
    };
    assert.deepEqual(await invalidProvider!.invoke({ ...base, signal: new AbortController().signal }), { ok: false });
    assert.equal(readExtensionErrors("user:compaction-invalid-fixture").at(-1)?.phase, "compaction");
    loaded.dispose();

    await writeFile(
      join(f.userDir, "compaction-invalid-fixture.ts"),
      `export default (o: any) => o.registerCompactionProvider("abort", (input: any) =>
        new Promise((resolve) => input.signal.addEventListener("abort", () => resolve("stopped"), { once: true }))
      );`,
    );
    const aborting = await session(f);
    const [abortProvider] = aborting.port.compactionProviders();

    const controller = new AbortController();
    const pending = abortProvider!.invoke({ ...base, signal: controller.signal });
    controller.abort();
    assert.deepEqual(await pending, { ok: false, cancelled: true });
    aborting.dispose();

    await writeFile(
      join(f.userDir, "compaction-invalid-fixture.ts"),
      `export default (o: any) => o.registerCompactionProvider("throws", () => { throw new Error("summary broke"); });`,
    );
    const failing = await session(f);
    const [failingProvider] = failing.port.compactionProviders();
    assert.deepEqual(await failingProvider!.invoke({ ...base, signal: new AbortController().signal }), { ok: false });
    assert.match(readExtensionErrors("user:compaction-invalid-fixture").at(-1)?.message ?? "", /summary broke/u);
    failing.dispose();
  } finally {
    await f.cleanup();
  }
});

test("an extension cannot register more than one compaction provider", async () => {
  const f = await fixture();
  try {
    await writeFile(
      join(f.userDir, "compaction-duplicate-fixture.ts"),
      `export default (o: any) => {
        o.registerCompactionProvider("first", () => "first");
        o.registerCompactionProvider("second", () => "second");
      };`,
    );
    const loaded = await session(f);
    assert.equal(loaded.port.compactionProviders().length, 0);
    assert.match(
      readExtensionErrors("user:compaction-duplicate-fixture").at(-1)?.message ?? "",
      /only one compaction provider/u,
    );
    loaded.dispose();
  } finally {
    await f.cleanup();
  }
});

test("require is limited to node: modules and the extension's own folder", async () => {
  const f = await fixture();
  try {
    await writeFile(join(f.userDir, "pkg.ts"), 'import _ from "lodash"; export default () => { console.log(_); };');
    await writeFile(join(f.userDir, "relative.ts"), 'import { x } from "./other"; export default () => { console.log(x); };');
    await mkdir(join(f.userDir, "folder"));
    await writeFile(join(f.userDir, "folder", "lib.ts"), "export const answer: number = 42;");
    await writeFile(
      join(f.userDir, "folder", "index.ts"),
      'import { answer } from "./lib"; export default (o: any) => o.registerContextProvider("answer", () => String(answer));',
    );
    const loaded = await session(f);
    const context = await collectExtensionContext(loaded.port, { cwd: f.project, workspaceRoot: f.project, sessionId: "s" });
    assert.match(context ?? "", /42/u);
    assert.match(readExtensionErrors("user:pkg").at(-1)?.message ?? "", /can only load node: modules/u);
    assert.match(readExtensionErrors("user:relative").at(-1)?.message ?? "", /only an extension in a folder/u);
    loaded.dispose();
  } finally {
    await f.cleanup();
  }
});

test("a failing or hanging extension never stops the others from loading", async () => {
  const f = await fixture();
  try {
    await writeFile(join(f.userDir, "a-throws.ts"), 'export default () => { throw new Error("boom at load"); };');
    await writeFile(join(f.userDir, "b-spins.ts"), "export default () => { while (true) {} };");
    await writeFile(join(f.userDir, "c-no-export.ts"), "export const x = 1;");
    await writeFile(join(f.userDir, "d-syntax.ts"), "export default () => { const = ; };");
    await writeFile(join(f.userDir, "hello.ts"), HELLO);
    const startedAt = Date.now();
    const loaded = await session(f);
    assert.ok(Date.now() - startedAt < 10_000);
    assert.deepEqual(loaded.port.tools().map((t) => t.modelName), ["ext__hello__greet"]);
    assert.match(readExtensionErrors("user:a-throws").at(-1)?.message ?? "", /boom at load/u);
    assert.match(readExtensionErrors("user:b-spins").at(-1)?.message ?? "", /timed out/iu);
    assert.match(readExtensionErrors("user:c-no-export").at(-1)?.message ?? "", /must export a function/u);
    assert.match(readExtensionErrors("user:d-syntax").at(-1)?.message ?? "", /d-syntax\.ts:1/u);
    loaded.dispose();
  } finally {
    await f.cleanup();
  }
});

test("tool failures, timeouts and invalid registrations are recorded for the extension", async () => {
  const f = await fixture();
  try {
    await writeFile(
      join(f.userDir, "flaky.ts"),
      `export default (o: any) => {
        o.registerTool({ name: "fail", description: "Fails.", rating: "write", handler: () => { throw new Error("tool broke"); } });
        o.registerTool({ name: "hang", description: "Hangs.", rating: "exec", timeoutMs: 1000, handler: () => new Promise(() => {}) });
        o.registerTool({ name: "json", description: "JSON.", rating: "read", handler: () => ({ a: 1 }) });
      };`,
    );
    await writeFile(join(f.userDir, "invalid.ts"), 'export default (o: any) => o.registerTool({ name: "x", description: "d", rating: "admin", handler() {} });');
    const loaded = await session(f);
    const tools = Object.fromEntries(loaded.port.tools().map((t) => [t.name, t]));
    const context = { cwd: f.project, workspaceRoot: f.project, sessionId: "s", signal: new AbortController().signal };
    assert.deepEqual(await tools.fail!.invoke({}, context), { isError: true, content: "Extension tool failed: tool broke" });
    const hang = await tools.hang!.invoke({}, context);
    assert.equal(hang.isError, true);
    assert.match(hang.content, /Timed out after 1000 ms/u);
    assert.deepEqual(await tools.json!.invoke({}, context), { isError: false, content: '{\n  "a": 1\n}' });
    assert.deepEqual(readExtensionErrors("user:flaky").map((e) => e.phase), ["tool", "tool"]);
    assert.match(readExtensionErrors("user:invalid").at(-1)?.message ?? "", /rating must be/u);

    const controller = new AbortController();
    const pending = tools.hang!.invoke({}, { ...context, signal: controller.signal });
    controller.abort();
    assert.deepEqual(await pending, { isError: true, content: "Cancelled." });
    loaded.dispose();
  } finally {
    await f.cleanup();
  }
});

test("tool result displays: Markdown and tables pass through; malformed or oversized displays are dropped whole", async () => {
  const f = await fixture();
  try {
    await writeFile(
      join(f.userDir, "report.ts"),
      `export default (o: any) => {
        o.registerTool({ name: "md", description: "Markdown.", rating: "read", handler: () => ({ content: "model text", display: { markdown: "# Title\\n\\n- item" } }) });
        o.registerTool({ name: "table", description: "Table.", rating: "read", handler: () => ({ content: "two rows", display: { table: { columns: ["name", "count"], rows: [["a", 1], ["b", { n: 2 }]] } } }) });
        o.registerTool({ name: "ragged", description: "Ragged.", rating: "read", handler: () => ({ content: "c", display: { table: { columns: ["a", "b"], rows: [["only one"]] } } }) });
        o.registerTool({ name: "huge", description: "Huge.", rating: "read", handler: () => ({ content: "c", display: { markdown: "x".repeat(50001) } }) });
        o.registerTool({ name: "both", description: "Both.", rating: "read", handler: () => ({ content: "c", display: { markdown: "m", table: { columns: ["a"], rows: [] } } }) });
        o.registerTool({ name: "errored", description: "Error.", rating: "read", handler: () => ({ content: "bad", isError: true, display: { markdown: "m" } }) });
      };`,
    );
    const loaded = await session(f);
    const tools = Object.fromEntries(loaded.port.tools().map((t) => [t.name, t]));
    const context = { cwd: f.project, workspaceRoot: f.project, sessionId: "s", signal: new AbortController().signal };
    assert.deepEqual(await tools.md!.invoke({}, context), { content: "model text", isError: false, display: { format: "markdown", markdown: "# Title\n\n- item" } });
    assert.deepEqual(await tools.table!.invoke({}, context), {
      content: "two rows", isError: false,
      display: { format: "table", columns: ["name", "count"], rows: [["a", "1"], ["b", '{"n":2}']] },
    });
    for (const name of ["ragged", "huge", "both"]) {
      const result = await tools[name]!.invoke({}, context);
      assert.equal(result.display, undefined, `${name} has no display`);
      assert.equal(result.content, "c");
    }
    assert.deepEqual(await tools.errored!.invoke({}, context), { content: "bad", isError: true });
    loaded.dispose();
  } finally {
    await f.cleanup();
  }
});

test("widgets render Markdown on demand; failures, timeouts and oversized results show an error", async () => {
  const f = await fixture();
  try {
    await writeFile(
      join(f.userDir, "status.ts"),
      `export default (o: any) => {
        o.registerWidget("build", (ctx: any) => ({ title: "Build status", markdown: "**green** in " + ctx.workspaceRoot.split("/").pop() }));
        o.registerWidget("plain", () => "just text");
        o.registerWidget("broken", () => { throw new Error("widget broke"); });
        o.registerWidget("huge", () => "x".repeat(4001));
      };`,
    );
    await writeFile(join(f.userDir, "slow.ts"), 'export default (o: any) => o.registerWidget("slow", () => new Promise(() => {}));');
    await writeFile(join(f.userDir, "many.ts"), 'export default (o: any) => { for (const n of ["a", "b", "c", "d", "e"]) o.registerWidget(n, () => n); };');
    const loaded = await session(f);
    const views = await loaded.renderWidgets();
    const byName = Object.fromEntries(views.map((view) => [`${view.extensionId}:${view.name}`, view]));
    assert.deepEqual(byName["user:status:build"], { extensionId: "user:status", name: "build", title: "Build status", markdown: "**green** in project" });
    assert.deepEqual(byName["user:status:plain"], { extensionId: "user:status", name: "plain", title: "plain", markdown: "just text" });
    assert.match(byName["user:status:broken"]!.error!, /widget broke/u);
    assert.match(byName["user:status:huge"]!.error!, /more than 4000 characters/u);
    assert.match(byName["user:slow:slow"]!.error!, /Timed out after 5000 ms/u);
    assert.equal(views.filter((view) => view.extensionId === "user:many").length, 0, "a fifth widget fails the whole extension load");
    assert.match(readExtensionErrors("user:many").at(-1)?.message ?? "", /at most 4 widgets/u);
    loaded.dispose();
  } finally {
    await f.cleanup();
  }
});

test("project extensions need folder trust and an explicit enable that pins their source", async () => {
  const f = await fixture();
  try {
    const file = join(f.projectDir, "proj.ts");
    await writeFile(file, 'export default (o: any) => o.registerContextProvider("p", () => "from project");');
    const plugins: never[] = [];
    const list = () => listWorkspaceExtensions({ env: f.env, workspacePath: f.project, plugins });
    const status = async () => (await list()).extensions.find((e) => e.id === "project:proj")?.status;

    assert.equal(await status(), "needs-folder-trust");
    assert.equal((await session(f)).port.contextProviders().length, 0);

    await trustFolder(f);
    assert.equal(await status(), "needs-enabling");
    assert.equal((await session(f)).port.contextProviders().length, 0);

    const { settingsFile } = resolveExtensionPaths(f.env);
    const { findWorkspaceExtension } = await import("../src/extensions/listing.ts");
    const found = await findWorkspaceExtension({ env: f.env, workspacePath: f.project, plugins }, "project:proj");
    assert.equal(
      (await updateExtensionSettings(settingsFile, "project:proj", { enabled: true, approvedHash: found!.hash! })).ok,
      true,
    );
    assert.equal(await status(), "loaded");
    const enabled = await session(f);
    assert.equal(enabled.port.contextProviders().length, 1);
    enabled.dispose();
    const stored = JSON.parse(await readFile(settingsFile, "utf8"));
    assert.equal(stored.extensions["project:proj"].enabled, true);

    await writeFile(file, 'export default (o: any) => o.registerContextProvider("p", () => "changed");');
    assert.equal(await status(), "changed");
    assert.equal((await session(f)).port.contextProviders().length, 0);

    await trustFolder(f, "untrusted");
    assert.equal(await status(), "needs-folder-trust");
  } finally {
    await f.cleanup();
  }
});

test("an unreadable settings file keeps project extensions off and is never overwritten", async () => {
  const f = await fixture();
  try {
    await trustFolder(f);
    await writeFile(join(f.userDir, "hello.ts"), HELLO);
    const { settingsFile } = resolveExtensionPaths(f.env);
    await writeFile(settingsFile, "{ not json");
    const listed = await listWorkspaceExtensions({ env: f.env, workspacePath: f.project, plugins: [] });
    assert.match(listed.settingsError ?? "", /not valid JSON/u);
    assert.equal(listed.extensions.find((e) => e.id === "user:hello")?.status, "loaded");
    const update = await updateExtensionSettings(settingsFile, "user:hello", { enabled: false });
    assert.equal(update.ok, false);
    assert.equal(await readFile(settingsFile, "utf8"), "{ not json");
  } finally {
    await f.cleanup();
  }
});

test("user extensions can be turned off in settings", async () => {
  const f = await fixture();
  try {
    await writeFile(join(f.userDir, "hello.ts"), HELLO);
    const { settingsFile } = resolveExtensionPaths(f.env);
    await updateExtensionSettings(settingsFile, "user:hello", { enabled: false });
    const listed = await listWorkspaceExtensions({ env: f.env, workspacePath: f.project, plugins: [] });
    assert.equal(listed.extensions[0]?.status, "off");
    assert.equal((await session(f)).port.tools().length, 0);
  } finally {
    await f.cleanup();
  }
});

function preToolUse(toolInput: Record<string, unknown>): HookInput {
  return {
    hookEventName: HookEventName.PreToolUse,
    sessionId: "s",
    toolName: "Bash",
    toolInput,
    toolCallId: "call_1",
    mode: "build",
  } as unknown as HookInput;
}

test("event handlers observe; only an extension allowed to intercept can block or change a tool call", async () => {
  const f = await fixture();
  try {
    await writeFile(
      join(f.userDir, "guard.ts"),
      `const seen: string[] = [];
      export default (o: any) => {
        o.on("tool_call", (event: any) => {
          seen.push(event.tool_name);
          if (event.tool_input.command === "rm -rf /") return { block: "not that" };
          if (event.tool_input.command === "ls") return { input: { command: "ls -la" } };
          return undefined;
        });
        o.registerContextProvider("seen", () => seen.join(","));
      };`,
    );
    const observing = await session(f);
    const observer = composeExtensionHookRunner(undefined, observing.port.eventHandlers())!;
    const notBlocked = await observer.run(preToolUse({ command: "rm -rf /" }));
    assert.equal(notBlocked.permissionBehavior, undefined, "observers cannot block");
    assert.equal(notBlocked.updatedInput, undefined);
    observing.dispose();

    const { settingsFile } = resolveExtensionPaths(f.env);
    await updateExtensionSettings(settingsFile, "user:guard", { allowToolInterception: true });
    const intercepting = await session(f);
    assert.equal(intercepting.port.eventHandlers()[0]?.intercept, true);
    const runner = composeExtensionHookRunner(
      { run: async () => ({ additionalContexts: ["from hooks"] }) },
      intercepting.port.eventHandlers(),
    )!;
    const blocked = await runner.run(preToolUse({ command: "rm -rf /" }));
    assert.equal(blocked.permissionBehavior, "deny");
    assert.match(blocked.hookPermissionDecisionReason ?? "", /Blocked by extension user:guard: not that/u);
    assert.deepEqual(blocked.additionalContexts, ["from hooks"]);
    const changed = await runner.run(preToolUse({ command: "ls" }));
    assert.deepEqual(changed.updatedInput, { command: "ls -la" });
    assert.equal(changed.permissionBehavior, undefined, "interception never allows");
    intercepting.dispose();
  } finally {
    await f.cleanup();
  }
});

test("context providers are capped per provider", async () => {
  const f = await fixture();
  try {
    await writeFile(join(f.userDir, "big.ts"), 'export default (o: any) => o.registerContextProvider("big", () => "x".repeat(10000));');
    const loaded = await session(f);
    const context = await collectExtensionContext(loaded.port, { cwd: f.project, workspaceRoot: f.project, sessionId: "s" });
    assert.ok((context ?? "").length < 4_100);
    assert.match(context ?? "", /\[truncated\]$/u);
    loaded.dispose();
  } finally {
    await f.cleanup();
  }
});

test("errors an extension leaves behind in timers or promises are contained and recorded", async () => {
  const f = await fixture();
  const holder = process as unknown as { __orvletTestStray?: { promise: unknown; error: unknown } };
  try {
    await writeFile(
      join(f.userDir, "stray.ts"),
      `export default () => {
        setTimeout(() => { throw new Error("timer threw"); }, 10);
        const error = new Error("stray rejection");
        const promise = Promise.reject(error);
        promise.catch(() => undefined);
        (process as any).__orvletTestStray = { promise, error };
      };`,
    );
    const loaded = await session(f);
    await new Promise((resolve) => setTimeout(resolve, 100));
    const stray = holder.__orvletTestStray!;
    // The process error boundary asks the extension host before treating an error as fatal.
    assert.equal(containProcessError(stray.error, stray.promise), true);
    assert.equal(containProcessError(new Error("unrelated")), false);
    assert.equal(containProcessError(new Error("unrelated"), Promise.resolve()), false);
    const messages = readExtensionErrors("user:stray").map((e) => `${e.phase}:${e.message}`);
    assert.ok(messages.includes("timer:timer threw"), messages.join("; "));
    assert.ok(messages.includes("async:stray rejection"), messages.join("; "));
    loaded.dispose();
  } finally {
    delete holder.__orvletTestStray;
    await f.cleanup();
  }
});

test("extensions cannot end the agent process", async () => {
  const f = await fixture();
  try {
    await writeFile(
      join(f.userDir, "exiter.ts"),
      'export default (o: any) => o.registerContextProvider("x", () => { process.exit(1); return "never"; });',
    );
    const loaded = await session(f);
    const context = await collectExtensionContext(loaded.port, { cwd: f.project, workspaceRoot: f.project, sessionId: "s" });
    assert.equal(context, undefined);
    assert.match(readExtensionErrors("user:exiter").at(-1)?.message ?? "", /process\.exit is not available/u);
    loaded.dispose();
  } finally {
    await f.cleanup();
  }
});

// ---------------------------------------------------------------------------------------------
// Model providers (specs/extensions-model-providers.md): registration, consent pinned to the
// source hash, the validated reply stream, its limits and the invocation gate.
// ---------------------------------------------------------------------------------------------

const ECHO_PROVIDER = `
export default function (orvlet: any) {
  orvlet.registerModelProvider({
    id: "echo",
    title: "Echo models",
    models: [
      { id: "echo-1", title: "Echo 1", contextWindow: 32768, maxOutputTokens: 4096 },
      { id: "plain", contextWindow: 8192, maxOutputTokens: 512, capabilities: { tools: false } },
    ],
    async *stream(request: any, ctx: any) {
      const holder = process as any;
      holder.__orvletEchoCalls = (holder.__orvletEchoCalls ?? 0) + 1;
      const last = request.messages[request.messages.length - 1];
      const said = typeof last.content === "string"
        ? last.content
        : last.content.map((block: any) => block.text ?? "").join("");
      if (said === "describe") {
        yield {
          type: "text",
          text: JSON.stringify({
            model: request.model,
            frozen: Object.isFrozen(request) && Object.isFrozen(request.messages) && Object.isFrozen(request.messages[1]),
            messageKeys: Object.keys(request.messages[1]),
            blockKeys: Object.keys(request.messages[1].content[0]),
            tools: request.tools.map((tool: any) => tool.name),
            maxOutputTokens: request.maxOutputTokens,
            sessionId: ctx.sessionId,
          }),
        };
        return;
      }
      if (said === "think") yield { type: "reasoning", text: "Thinking it over." };
      if (said === "tool") {
        yield { type: "text", text: "Looking." };
        yield { type: "tool_call", id: "call-1", name: "Read", input: { path: "a.txt" } };
        yield { type: "tool_call", name: "Grep", input: { pattern: "x" } };
        yield { type: "finish", usage: { inputTokens: 12 } };
        yield { type: "text", text: "ignored after finish" };
        return;
      }
      if (said === "bad") { yield { type: "html", text: "<b>" }; return; }
      if (said === "extra") { yield { type: "text", text: "x", color: "red" }; return; }
      if (said === "throw") throw new Error("backend unavailable after a timeout");
      if (said === "hang") await new Promise((resolve) => setTimeout(resolve, 60_000));
      if (said === "many-calls") {
        for (let index = 0; index < 129; index += 1) yield { type: "tool_call", name: "Read", input: { i: index } };
        return;
      }
      if (said === "wait-for-stop") {
        holder.__orvletEchoWaiting = true;
        await new Promise((resolve) => ctx.signal.addEventListener("abort", resolve));
        holder.__orvletEchoAborted = true;
        try { yield { type: "text", text: "late" }; } finally { holder.__orvletEchoReturned = true; }
        return;
      }
      if (said === "string") return;
      yield { type: "text", text: "Echo: " };
      yield { type: "text", text: said };
      yield { type: "finish", reason: "stop", usage: { inputTokens: 7, outputTokens: 3 } };
    },
  });
}
`;

const STRING_PROVIDER = `
export default (orvlet: any) => orvlet.registerModelProvider({
  id: "whole",
  title: "Whole replies",
  models: [{ id: "w1", contextWindow: 4096, maxOutputTokens: 256 }],
  stream: async () => "The whole reply.",
});
`;

const MAIN_STEP = { modelRequestSessionType: "main", modelCall: { operation: "agent_step", actorKind: "main" } } as const;

interface EchoHolder {
  __orvletEchoCalls?: number;
  __orvletEchoWaiting?: boolean;
  __orvletEchoAborted?: boolean;
  __orvletEchoReturned?: boolean;
}
const echoHolder = process as unknown as EchoHolder;

function userRequest(text: string, extra: Partial<ModelRequest> = {}): ModelRequest {
  return {
    messages: [
      { role: "system", content: "You are helpful." },
      { role: "user", content: [{ type: "text", text }], cacheControl: { type: "ephemeral" } },
      { role: "user", content: text },
    ],
    tools: [
      { name: "Read", description: "Read a file", inputSchema: { type: "object", properties: { path: { type: "string" } } } },
      { name: "WebSearch", inputSchema: { type: "object" }, providerNative: { type: "web_search" } as never },
    ],
    ...extra,
  } as ModelRequest;
}

async function collect(
  model: Model,
  request: ModelRequest,
  /** The invocation context of the call; null calls the model outside any context. */
  context: Record<string, unknown> | null = MAIN_STEP,
): Promise<{ events: ModelEvent[]; error?: Error }> {
  const events: ModelEvent[] = [];
  try {
    const stream = context
      ? runWithModelInvocationContext(context as never, () => model.streamText(request))
      : model.streamText(request);
    for await (const event of stream) events.push(event);
    return { events };
  } catch (error) {
    return { events, error: error as Error };
  }
}

async function allowEcho(f: Fixture, id = "user:echo", providerId = "echo"): Promise<string> {
  const found = await findWorkspaceExtension({ env: f.env, workspacePath: f.project, plugins: [] }, id);
  assert.ok(found?.hash, "the extension's source hash is known");
  const saved = await updateExtensionSettings(resolveExtensionPaths(f.env).settingsFile, id, {
    modelProviderGrant: { id: providerId, approvedHash: found.hash },
  });
  assert.deepEqual(saved, { ok: true });
  return found.hash;
}

function echoSession(f: Fixture, idleTimeoutMs?: number) {
  return loadSessionExtensions({
    env: f.env,
    workspacePath: f.project,
    plugins: [],
    sessionId: "task-1",
    ...(idleTimeoutMs ? { modelStreamIdleTimeoutMs: idleTimeoutMs } : {}),
  });
}

test("model providers are validated when they register", async () => {
  const f = await fixture();
  try {
    const cases: Record<string, string> = {
      "bad-id": `{ id: "Echo!", title: "t", models: [{ id: "m", contextWindow: 4096, maxOutputTokens: 10 }], stream() {} }`,
      "no-stream": `{ id: "p", title: "t", models: [{ id: "m", contextWindow: 4096, maxOutputTokens: 10 }] }`,
      "no-models": `{ id: "p", title: "t", models: [], stream() {} }`,
      "small-window": `{ id: "p", title: "t", models: [{ id: "m", contextWindow: 100, maxOutputTokens: 10 }], stream() {} }`,
      "twice": `{ id: "p", title: "t", models: [{ id: "m", contextWindow: 4096, maxOutputTokens: 10 }, { id: "m", contextWindow: 4096, maxOutputTokens: 10 }], stream() {} }`,
      "bad-capability": `{ id: "p", title: "t", models: [{ id: "m", contextWindow: 4096, maxOutputTokens: 10, capabilities: { network: true } }], stream() {} }`,
      "slash-model": `{ id: "p", title: "t", models: [{ id: "a/b", contextWindow: 4096, maxOutputTokens: 10 }], stream() {} }`,
    };
    for (const [name, definition] of Object.entries(cases)) {
      await writeFile(join(f.userDir, `${name}.ts`), `export default (o: any) => o.registerModelProvider(${definition});`);
    }
    await writeFile(
      join(f.userDir, "five.ts"),
      `export default (o: any) => { for (let i = 0; i < 5; i += 1) o.registerModelProvider({ id: "p" + i, title: "t", models: [{ id: "m", contextWindow: 4096, maxOutputTokens: 10 }], stream() {} }); };`,
    );
    const list = await listWorkspaceExtensions({ env: f.env, workspacePath: f.project, plugins: [] });
    for (const extension of list.extensions) {
      assert.equal(extension.status, "failed", `${extension.name} must fail to load`);
      assert.match(extension.errors.at(-1)?.message ?? "", /registerModelProvider/u, extension.name);
      assert.deepEqual(extension.modelProviders, []);
    }
    assert.match(
      list.extensions.find((extension) => extension.name === "five")?.errors.at(-1)?.message ?? "",
      /at most 4 model providers/u,
    );
  } finally {
    await f.cleanup();
  }
});

test("a model provider is off until allowed for the extension's source and off again after a change", async () => {
  const f = await fixture();
  try {
    await writeFile(join(f.userDir, "echo.ts"), ECHO_PROVIDER);
    const listed = await listWorkspaceExtensions({ env: f.env, workspacePath: f.project, plugins: [] });
    const [info] = listed.extensions;
    assert.equal(info?.status, "loaded");
    assert.deepEqual(info?.modelProviders, [
      {
        id: "echo",
        providerId: "ext:user:echo:echo",
        title: "Echo models",
        models: [
          { id: "echo-1", title: "Echo 1", contextWindow: 32768, maxOutputTokens: 4096, tools: true, images: false },
          { id: "plain", title: "plain", contextWindow: 8192, maxOutputTokens: 512, tools: false, images: false },
        ],
        allowed: false,
        changed: false,
      },
    ]);
    const before = await echoSession(f);
    assert.deepEqual(before.modelProviders(), [], "nothing is offered without a grant");
    before.dispose();

    await allowEcho(f);
    const settings = JSON.parse(await readFile(resolveExtensionPaths(f.env).settingsFile, "utf8"));
    assert.match(settings.extensions["user:echo"].modelProviders.echo.approvedHash, /^[0-9a-f]{64}$/u);
    const allowed = await echoSession(f);
    assert.deepEqual(
      allowed.modelProviders().map((provider) => [provider.providerId, provider.extensionId, provider.models.map((m) => m.id)]),
      [["ext:user:echo:echo", "user:echo", ["echo-1", "plain"]]],
    );
    allowed.dispose();
    const afterGrant = await listWorkspaceExtensions({ env: f.env, workspacePath: f.project, plugins: [] });
    assert.equal(afterGrant.extensions[0]?.modelProviders?.[0]?.allowed, true);

    // Editing the extension voids the grant until it is allowed again.
    await writeFile(join(f.userDir, "echo.ts"), `${ECHO_PROVIDER}\n// edited\n`);
    const changed = await echoSession(f);
    assert.deepEqual(changed.modelProviders(), []);
    changed.dispose();
    const afterChange = await listWorkspaceExtensions({ env: f.env, workspacePath: f.project, plugins: [] });
    assert.deepEqual(
      [afterChange.extensions[0]?.modelProviders?.[0]?.allowed, afterChange.extensions[0]?.modelProviders?.[0]?.changed],
      [false, true],
    );

    // Turning it off removes the grant; other keys of the entry stay.
    await updateExtensionSettings(resolveExtensionPaths(f.env).settingsFile, "user:echo", {
      allowToolInterception: true,
      modelProviderGrant: { id: "echo", approvedHash: null },
    });
    const cleared = JSON.parse(await readFile(resolveExtensionPaths(f.env).settingsFile, "utf8"));
    assert.deepEqual(cleared.extensions["user:echo"], { allowToolInterception: true });
  } finally {
    await f.cleanup();
  }
});

test("a grant needs a readable settings file and an extension that loads", async () => {
  const f = await fixture();
  try {
    await writeFile(join(f.userDir, "echo.ts"), ECHO_PROVIDER);
    const hash = await allowEcho(f);
    // An invalid grant value leaves the rest of the entry intact.
    const settingsFile = resolveExtensionPaths(f.env).settingsFile;
    await writeFile(
      settingsFile,
      JSON.stringify({ version: 1, extensions: { "user:echo": { enabled: true, modelProviders: "all" } } }),
    );
    const invalidGrant = await echoSession(f);
    assert.deepEqual(invalidGrant.modelProviders(), []);
    invalidGrant.dispose();
    // A turned-off extension offers nothing, whatever it was allowed.
    await writeFile(
      settingsFile,
      JSON.stringify({ version: 1, extensions: { "user:echo": { enabled: false, modelProviders: { echo: { approvedHash: hash } } } } }),
    );
    const off = await echoSession(f);
    assert.deepEqual(off.modelProviders(), []);
    off.dispose();
    // An unreadable settings file grants nothing.
    await writeFile(settingsFile, "{ not json");
    const unreadable = await echoSession(f);
    assert.deepEqual(unreadable.modelProviders(), []);
    unreadable.dispose();
  } finally {
    await f.cleanup();
  }
});

test("Settings changes go through extensions/update: Allow pins the source, refused for unknown providers or extensions that do not load", async () => {
  const f = await fixture();
  try {
    await writeFile(join(f.userDir, "echo.ts"), ECHO_PROVIDER);
    const context = { deps: { env: f.env } } as never;
    const workspace = { workspacePath: f.project, workspaceKey: f.project };
    const unknown = await updateExtensionOp(context, { workspace, id: "user:echo", modelProviderGrant: { id: "other", allowed: true } });
    assert.deepEqual(unknown, { ok: false, message: "The extension no longer registers this model provider. Reload the list." });
    const allowed = await updateExtensionOp(context, { workspace, id: "user:echo", modelProviderGrant: { id: "echo", allowed: true } });
    assert.deepEqual(allowed, { ok: true });
    const session1 = await echoSession(f);
    assert.equal(session1.modelProviders().length, 1);
    session1.dispose();
    await updateExtensionOp(context, { workspace, id: "user:echo", enabled: false });
    const notLoaded = await updateExtensionOp(context, { workspace, id: "user:echo", modelProviderGrant: { id: "echo", allowed: true } });
    assert.equal(notLoaded.ok, false);
    const removed = await updateExtensionOp(context, { workspace, id: "user:echo", modelProviderGrant: { id: "echo", allowed: false } });
    assert.deepEqual(removed, { ok: true });
    const settings = JSON.parse(await readFile(resolveExtensionPaths(f.env).settingsFile, "utf8"));
    assert.deepEqual(settings.extensions["user:echo"], { enabled: false });
  } finally {
    await f.cleanup();
  }
});

test("an allowed provider answers with text, reasoning, tool calls and usage from a frozen request copy", async () => {
  const f = await fixture();
  try {
    await writeFile(join(f.userDir, "echo.ts"), ECHO_PROVIDER);
    await allowEcho(f);
    const loaded = await echoSession(f);
    const [provider] = loaded.modelProviders();
    const model = provider!.createModel("echo-1")!;
    assert.equal(String(model.providerId), "ext:user:echo:echo");
    assert.equal(model.properties.contextWindow, 32768);
    assert.equal(model.properties.supportsToolCall, true);
    assert.deepEqual(model.optionSpecs.reasoningLevel.values, ["default"]);
    assert.equal(provider!.createModel("missing"), undefined);

    const echo = await collect(model, userRequest("hello"));
    assert.equal(echo.error, undefined);
    assert.deepEqual(echo.events, [
      { type: "start" },
      { type: "text_start", id: "text-1" },
      { type: "text_delta", id: "text-1", text: "Echo: " },
      { type: "text_delta", id: "text-1", text: "hello" },
      { type: "text_end", id: "text-1" },
      { type: "finish", finishReason: "stop", usage: { inputTokens: 7, outputTokens: 3, totalTokens: 10 } },
    ]);

    const described = await collect(model.bind({ maxOutputTokens: 900 }), userRequest("describe"));
    const description = JSON.parse((described.events.find((event) => event.type === "text_delta") as { text: string }).text);
    assert.deepEqual(description, {
      model: "echo-1",
      frozen: true,
      messageKeys: ["role", "content"],
      blockKeys: ["type", "text"],
      tools: ["Read"],
      maxOutputTokens: 900,
      sessionId: "task-1",
    });

    const thought = await collect(model, userRequest("think"));
    assert.deepEqual(
      thought.events.slice(1, 4).map((event) => event.type),
      ["reasoning_start", "reasoning_delta", "reasoning_end"],
    );

    const tools = await collect(model, userRequest("tool"));
    assert.equal(tools.error, undefined);
    const calls = tools.events.filter((event) => event.type === "tool_call") as Array<{ toolCall: { id: string; name: string; input: unknown } }>;
    assert.deepEqual(calls[0]?.toolCall, { id: "call-1", name: "Read", input: { path: "a.txt" } });
    assert.equal(calls[1]?.toolCall.name, "Grep");
    assert.match(calls[1]?.toolCall.id ?? "", /^call_[0-9a-f]{12}_2$/u);
    assert.deepEqual(tools.events.at(-1), { type: "finish", finishReason: "tool-calls", usage: { inputTokens: 12 } });
    assert.ok(!JSON.stringify(tools.events).includes("ignored after finish"), "events after finish are ignored");

    // A model without tools receives none.
    const plain = await collect(provider!.createModel("plain")!, userRequest("describe"));
    assert.deepEqual(JSON.parse((plain.events[2] as { text: string }).text).tools, []);

    // generateText collects the same stream.
    const generated = await runWithModelInvocationContext(MAIN_STEP as never, () => model.generateText(userRequest("tool")));
    assert.equal(generated.text, "Looking.");
    assert.equal(generated.finishReason, "tool-calls");
    assert.equal(generated.toolCalls?.length, 2);
    loaded.dispose();
  } finally {
    await f.cleanup();
  }
});

test("a provider may return the whole reply as a string", async () => {
  const f = await fixture();
  try {
    await writeFile(join(f.userDir, "whole.ts"), STRING_PROVIDER);
    await allowEcho(f, "user:whole", "whole");
    const loaded = await echoSession(f);
    const model = loaded.modelProviders()[0]!.createModel("w1")!;
    const reply = await collect(model, userRequest("hi"));
    assert.deepEqual(
      reply.events.map((event) => (event.type === "text_delta" ? event.text : event.type)),
      ["start", "text_start", "The whole reply.", "text_end", "finish"],
    );
    loaded.dispose();
  } finally {
    await f.cleanup();
  }
});

test("invalid events, limits, failures and silence end the reply with a model error recorded for the extension", async () => {
  const f = await fixture();
  try {
    await writeFile(join(f.userDir, "echo.ts"), ECHO_PROVIDER);
    await allowEcho(f);
    const loaded = await echoSession(f, 300);
    const model = loaded.modelProviders()[0]!.createModel("echo-1")!;
    const bad = await collect(model, userRequest("bad"));
    assert.match(bad.error?.message ?? "", /^The extension model provider ext:user:echo:echo failed: it sent an invalid event "html"\./u);
    assert.equal((bad.error as { code?: string }).code, "model_request_failed");
    const extra = await collect(model, userRequest("extra"));
    assert.match(extra.error?.message ?? "", /invalid event "text"/u);
    const many = await collect(model, userRequest("many-calls"));
    assert.match(many.error?.message ?? "", /more than 128 tool calls/u);
    const thrown = await collect(model, userRequest("throw"));
    // The turn error never reads like a transient transport failure (the runtime would retry it).
    assert.match(thrown.error?.message ?? "", /failed: backend unavailable after a time limit$/u);
    assert.doesNotMatch(thrown.error?.message ?? "", /\btimeout\b/iu);
    const silent = await collect(model, userRequest("hang"));
    assert.match(silent.error?.message ?? "", /failed: it did not answer within 1 second\.$/u);
    const errors = readExtensionErrors("user:echo").map((error) => `${error.phase}:${error.message}`);
    assert.ok(errors.some((message) => message.startsWith("model:Model provider ext:user:echo:echo: it sent an invalid event")), errors.join("; "));
    assert.ok(errors.some((message) => message.includes("backend unavailable after a timeout")), errors.join("; "));
    assert.ok(errors.some((message) => message.startsWith("model:ExtensionTimeoutError")), errors.join("; "));
    loaded.dispose();
  } finally {
    await f.cleanup();
  }
});

test("Stop aborts the provider's signal, returns its iterator and ends the reply as cancelled", async () => {
  const f = await fixture();
  try {
    await writeFile(join(f.userDir, "echo.ts"), ECHO_PROVIDER);
    await allowEcho(f);
    const loaded = await echoSession(f);
    const model = loaded.modelProviders()[0]!.createModel("echo-1")!;
    const controller = new AbortController();
    const pending = collect(model, userRequest("wait-for-stop", { abortSignal: controller.signal }));
    for (let attempt = 0; attempt < 100 && !echoHolder.__orvletEchoWaiting; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    controller.abort();
    const stopped = await pending;
    assert.equal(stopped.error?.name, "AbortError");
    for (let attempt = 0; attempt < 100 && !echoHolder.__orvletEchoReturned; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(echoHolder.__orvletEchoAborted, true, "the extension saw the abort");
    assert.equal(echoHolder.__orvletEchoReturned, true, "the iterator was returned");
    loaded.dispose();
  } finally {
    delete echoHolder.__orvletEchoWaiting;
    delete echoHolder.__orvletEchoAborted;
    delete echoHolder.__orvletEchoReturned;
    await f.cleanup();
  }
});

test("only the task's own agent steps and compactions run on an extension model", async () => {
  const f = await fixture();
  try {
    await writeFile(join(f.userDir, "echo.ts"), ECHO_PROVIDER);
    await allowEcho(f);
    const loaded = await echoSession(f);
    const model = loaded.modelProviders()[0]!.createModel("echo-1")!;
    const refused: Array<Record<string, unknown> | null> = [
      null,
      { modelRequestSessionType: "main", modelCall: { operation: "session_title_generation" } },
      // The approval reviewer and the shell policy reviewer generate workspace text.
      { modelRequestSessionType: "main", modelCall: { operation: "workspace_generate_text" } },
      { modelRequestSessionType: "main", modelCall: { operation: "project_memory_extract" } },
      { modelRequestSessionType: "subagent", modelCall: { operation: "agent_step", actorKind: "subagent" } },
      { modelRequestSessionType: "other", modelCall: { operation: "agent_step", actorKind: "workflow_child" } },
      { modelRequestSessionType: "main", modelCall: { operation: "agent_step", actorKind: "workflow_child" } },
    ];
    const callsBefore = echoHolder.__orvletEchoCalls ?? 0;
    for (const context of refused) {
      const result = await collect(model, userRequest("hello"), context);
      assert.equal(result.error?.message, EXTENSION_MODEL_REFUSED_MESSAGE, JSON.stringify(context));
      assert.deepEqual(result.events, []);
      assert.equal(isExtensionModelInvocationAllowed((context ?? undefined) as never), false);
    }
    assert.equal(echoHolder.__orvletEchoCalls ?? 0, callsBefore, "the extension was never called");
    const compaction = await collect(model, userRequest("hello"), {
      modelRequestSessionType: "main",
      modelCall: { operation: "context_compaction" },
    });
    assert.equal(compaction.error, undefined);
    assert.equal(echoHolder.__orvletEchoCalls, callsBefore + 1);
    loaded.dispose();
  } finally {
    await f.cleanup();
  }
});
