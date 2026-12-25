// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/hook-runtime-events-rows-1823-1842-1895.test.ts
// specs/hooks.md ("Runtime events", "Compaction and prompt submission", "Background command
// hooks"): a real app with a real SQLite session store, a scripted loopback model and real command
// hooks (a Node script) in an isolated home.
// - row 1823: CwdChanged, FileChanged, InstructionsLoaded, ConfigChange, PostCompact, StopFailure
//   and TaskCreated hooks run with their documented input;
// - row 1842: PreCompact and PostCompact run around a compaction; a UserPromptSubmit hook blocks a
//   prompt or adds context that reaches the model and is stored in the history;
// - row 1895: a command hook marked async runs in the background with its own timeout and cannot
//   block the action that raised it.
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { createConfig } from "@orvlet/adapters/config";
import { SqliteSessionStore } from "@orvlet/adapters/storage";
import { createOrvletApp } from "../src/app/create-app.ts";
import { startProcessProviderRegistryRuntime } from "../src/app/process-provider-registry-runtime.ts";
import { getSessionDbPath } from "../src/app/session-store.ts";
import { createAcpHome, startFakeModel, type AcpHome, type FakeModel } from "./acp-harness.ts";

let home: AcpHome;
let model: FakeModel;
let store: SqliteSessionStore;
let providerRuntime: Awaited<ReturnType<typeof startProcessProviderRegistryRuntime>>;
let logPath: string;
let hookScript: string;
const sessionEvents: Array<{ type: string; payload?: Record<string, unknown> }> = [];

/** Appends the hook input as one JSON line; exits by the rules of the prompt. */
const HOOK_SOURCE = `
const fs = require("node:fs");
const [, , tag, logPath, mode, arg] = process.argv;
const input = JSON.parse(fs.readFileSync(0, "utf8"));
fs.appendFileSync(logPath, JSON.stringify({ tag, name: input.hook_event_name, input }) + "\\n");
if (mode === "block-prompt" && String(input.prompt).includes("BLOCKME")) {
  process.stderr.write("blocked by the prompt hook");
  process.exit(2);
}
if (mode === "context") {
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: arg } }));
}
if (mode === "slow-block") {
  setTimeout(() => process.exit(2), Number(arg));
  return;
}
`;

before(async () => {
  model = await startFakeModel([]);
  home = await createAcpHome(model.port, undefined, { modelProperties: { contextWindow: 200_000, promptProfile: "full" } });
  providerRuntime = await startProcessProviderRegistryRuntime(home.env);
  store = await SqliteSessionStore.openStartup({ dbPath: getSessionDbPath(createConfig({ env: home.env })) });
  logPath = join(home.home, "hook-log.jsonl");
  hookScript = join(home.home, "hook.cjs");
  await writeFile(hookScript, HOOK_SOURCE);
  await writeFile(logPath, "");
  await writeFile(join(home.home, ".orvlet", "cli", "config.json"), "{}\n");
});

after(async () => {
  store.close();
  providerRuntime.dispose();
  await model.close();
  await home.cleanup();
});

function hook(tag: string, mode = "log", arg = "", extra: Record<string, unknown> = {}, matcher?: string) {
  return [
    {
      ...(matcher ? { matcher } : {}),
      hooks: [{ type: "command", command: `"${process.execPath}" "${hookScript}" ${tag} "${logPath}" ${mode} "${arg}"`, ...extra }],
    },
  ];
}

async function createApp(events: Record<string, unknown>) {
  return createOrvletApp({
    env: home.env,
    version: "test",
    sessionStore: store,
    providerRegistry: providerRuntime.runtime.registryService,
    eventSink: { onSessionEvent: async (event: { type: string; payload?: Record<string, unknown> }) => { sessionEvents.push(event); } },
    runtimeConfig: {
      modelStreaming: "on",
      workingDirectory: home.workspace,
      mode: "build",
      hooks: { enabled: true, timeoutMs: 20_000, maxOutputBytes: 32_768, events },
    } as never,
  });
}

interface LogEntry {
  tag: string;
  name: string;
  input: Record<string, unknown>;
}
async function readLog(): Promise<LogEntry[]> {
  const text = await readFile(logPath, "utf8");
  return text
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as LogEntry);
}
async function clearLog(): Promise<void> {
  await writeFile(logPath, "");
  sessionEvents.length = 0;
}
async function waitFor<T>(read: () => Promise<T | undefined>, label: string, timeoutMs = 20_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await read();
    if (value !== undefined) return value;
    await new Promise((done) => setTimeout(done, 25));
  }
  throw new Error(`timed out waiting for ${label}`);
}
const waitForHook = (name: string, count = 1) =>
  waitFor(async () => {
    const entries = (await readLog()).filter((entry) => entry.name === name);
    return entries.length >= count ? entries : undefined;
  }, `${name} hook`);

async function turn(app: Awaited<ReturnType<typeof createApp>>, text: string): Promise<string> {
  model.script.push({ text: ["Ok."] });
  const result = await app.submitPrompt({ text });
  return result.response;
}

test("row 1823: CwdChanged runs when /cd moves the working folder", { timeout: 60_000 }, async () => {
  await clearLog();
  await mkdir(join(home.workspace, "sub"), { recursive: true });
  const app = await createApp({ CwdChanged: hook("cwd") });
  try {
    await turn(app, "first");
    await app.submitPrompt({ text: "/cd sub" });
    const [entry] = await waitForHook("CwdChanged");
    assert.match(String(entry!.input.old_cwd), /project$/u);
    assert.match(String(entry!.input.new_cwd), /project\/sub$/u);
    assert.equal(entry!.input.hook_event_name, "CwdChanged");
  } finally {
    await app.close();
  }
});

test("row 1823: InstructionsLoaded runs for AGENTS.md at the start and for a nested one", { timeout: 60_000 }, async () => {
  await clearLog();
  await writeFile(join(home.workspace, "AGENTS.md"), "Root rules.\n");
  await mkdir(join(home.workspace, "pkg"), { recursive: true });
  await writeFile(join(home.workspace, "pkg", "AGENTS.md"), "Package rules.\n");
  await writeFile(join(home.workspace, "pkg", "file.txt"), "hello\n");
  const app = await createApp({ InstructionsLoaded: hook("instr") });
  try {
    model.script.push({ toolCall: { id: "call_read", name: "Read", arguments: { file_path: join(home.workspace, "pkg", "file.txt") } } });
    model.script.push({ text: ["Read it."] });
    await app.submitPrompt({ text: "read the package file" });
    const entries = await waitForHook("InstructionsLoaded", 2);
    const byReason = new Map(entries.map((entry) => [String(entry.input.load_reason), String(entry.input.file_path)]));
    assert.match(byReason.get("session_start") ?? "", /AGENTS\.md$/u);
    assert.match(byReason.get("nested_traversal") ?? "", /pkg\/AGENTS\.md$/u);
  } finally {
    await app.close();
  }
});

test("row 1823: FileChanged and ConfigChange run when a watched file changes", { timeout: 60_000 }, async () => {
  await clearLog();
  const app = await createApp({
    FileChanged: hook("file", "log", "", {}, ".envrc|notes.txt"),
    ConfigChange: hook("config"),
  });
  try {
    await turn(app, "start watching");
    await writeFile(join(home.workspace, ".envrc"), "export A=1\n");
    const [created] = await waitForHook("FileChanged");
    assert.match(String(created!.input.file_path), /\.envrc$/u);
    assert.equal(created!.input.event, "add");
    await writeFile(join(home.workspace, ".envrc"), "export A=2 # a longer line\n");
    const changed = await waitForHook("FileChanged", 2);
    assert.equal(changed[1]!.input.event, "change");
    // A file no hook asked for does not raise the event.
    await writeFile(join(home.workspace, "other.txt"), "x");
    await new Promise((done) => setTimeout(done, 500));
    assert.equal((await readLog()).filter((entry) => entry.name === "FileChanged").length, 2);

    await writeFile(join(home.home, ".orvlet", "cli", "config.json"), `${JSON.stringify({ ui: { theme: "x" } })}\n`);
    const [config] = await waitForHook("ConfigChange");
    assert.equal(config!.input.source, "user_settings");
    assert.match(String(config!.input.file_path), /config\.json$/u);
  } finally {
    await app.close();
    await writeFile(join(home.home, ".orvlet", "cli", "config.json"), "{}\n");
  }
});

test("row 1823: StopFailure runs when the provider fails the turn", { timeout: 60_000 }, async () => {
  await clearLog();
  const app = await createApp({ StopFailure: hook("fail") });
  try {
    model.script.push({ error: { status: 400, body: JSON.stringify({ error: { message: "the provider refused the request" } }) } });
    await app.submitPrompt({ text: "this will fail" }).catch(() => undefined);
    const [entry] = await waitForHook("StopFailure");
    assert.equal(entry!.input.error, "invalid_model_request");
    assert.ok(String(entry!.input.error_details).length > 0);
  } finally {
    await app.close();
  }
});

test("row 1823: TaskCreated runs for each new task list item", { timeout: 60_000 }, async () => {
  await clearLog();
  const app = await createApp({ TaskCreated: hook("task") });
  try {
    const todo = (content: string, status = "pending") => ({ content, status, priority: "medium" });
    model.script.push({ toolCall: { id: "call_todo_1", name: "TodoWrite", arguments: { todos: [todo("Write the spec"), todo("Add the tests")] } } });
    model.script.push({ toolCall: { id: "call_todo_2", name: "TodoWrite", arguments: { todos: [todo("Write the spec", "completed"), todo("Add the tests"), todo("Ship it")] } } });
    model.script.push({ text: ["Planned."] });
    await app.submitPrompt({ text: "plan the work" });
    const entries = await waitForHook("TaskCreated", 3);
    // The hooks run concurrently, so their order in the log is not the order of creation.
    assert.deepEqual(entries.map((entry) => String(entry.input.task_subject)).sort(), ["Add the tests", "Ship it", "Write the spec"]);
    await new Promise((done) => setTimeout(done, 300));
    assert.equal((await readLog()).filter((entry) => entry.name === "TaskCreated").length, 3, "an existing item is not created again");
  } finally {
    await app.close();
  }
});

test("rows 1823, 1842: PreCompact and PostCompact run around a compaction", { timeout: 90_000 }, async () => {
  await clearLog();
  const app = await createApp({ PreCompact: hook("pre"), PostCompact: hook("post") });
  try {
    await turn(app, "first message");
    await turn(app, "second message");
    model.script.push({ text: ["Summary of the conversation."] });
    await app.submitPrompt({ text: "/compact" });
    const [post] = await waitForHook("PostCompact");
    assert.equal(post!.input.trigger, "manual");
    assert.equal(typeof post!.input.compact_trigger, "string");
    const names = (await readLog()).map((entry) => entry.name);
    assert.ok(names.indexOf("PreCompact") >= 0 && names.indexOf("PreCompact") < names.indexOf("PostCompact"), names.join(","));
  } finally {
    await app.close();
  }
});

test("row 1842: a UserPromptSubmit hook adds context that reaches the model and the history, and can block a prompt", { timeout: 90_000 }, async () => {
  await clearLog();
  const app = await createApp({
    UserPromptSubmit: [
      ...hook("ctx", "context", "CTX-FROM-HOOK-7"),
      ...hook("guard", "block-prompt"),
    ],
  });
  try {
    await turn(app, "a normal prompt");
    assert.ok(JSON.stringify(model.turnRequests.at(-1)).includes("CTX-FROM-HOOK-7"), "context reaches the request");
    // The context is part of the conversation history: the next turn's request still carries it.
    await turn(app, "a second prompt");
    assert.ok(JSON.stringify(model.turnRequests.at(-1)).includes("CTX-FROM-HOOK-7"), "the context stays in the history");
    await writeFile(join(home.home, "messages-dump.json"), JSON.stringify(await store.messages({ sessionID: app.sessionId as never })));

    const before = model.turnRequests.length;
    model.script.push({ text: ["should not be asked"] });
    const blocked = await app.submitPrompt({ text: "BLOCKME please" }).catch((error: unknown) => error);
    assert.ok(!JSON.stringify(model.turnRequests.slice(before)).includes("BLOCKME"), "a blocked prompt is not sent to the model");
    assert.equal((blocked as { response?: string }).response, "blocked by the prompt hook", "the hook's reason is the turn's answer");
    assert.ok(!JSON.stringify(await store.messages({ sessionID: app.sessionId as never })).includes("BLOCKME please"), "a blocked prompt is not stored");
  } finally {
    await app.close();
    model.script.length = 0;
  }
});

test("row 1895: an async command hook runs in the background and cannot block", { timeout: 90_000 }, async () => {
  await clearLog();
  // The hook would block (exit 2) after 1.5 s, but it is async: it starts after the action.
  const app = await createApp({ UserPromptSubmit: hook("bg", "slow-block", "1500", { async: true }) });
  try {
    const startedAt = Date.now();
    const response = await turn(app, "run in the background");
    assert.equal(response, "Ok.");
    assert.ok(Date.now() - startedAt < 1_400, "the turn did not wait for the hook");
    assert.ok(model.turnRequests.length > 0);
    // The hook finishes later; its exit 2 changed nothing.
    await waitFor(async () => sessionEvents.find((event) => event.type === "hook_run_completed" || event.type === "hook_run_failed" || event.type === "hook_run_blocked"), "the background hook outcome");
    assert.equal((await readLog()).filter((entry) => entry.name === "UserPromptSubmit").length, 1);
  } finally {
    await app.close();
  }
});

test("row 1895: an async hook has its own timeout", { timeout: 90_000 }, async () => {
  await clearLog();
  const app = await createApp({ UserPromptSubmit: hook("bgslow", "slow-block", "8000", { async: true, timeoutMs: 400 }) });
  try {
    const response = await turn(app, "run a slow background hook");
    assert.equal(response, "Ok.");
    const outcome = await waitFor(async () => sessionEvents.find((event) => event.type === "hook_run_failed"), "the timeout", 15_000);
    assert.equal((outcome.payload as { outcome?: string } | undefined)?.outcome, "timed_out");
  } finally {
    await app.close();
  }
});
