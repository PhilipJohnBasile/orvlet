// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/hook-model-switch-interrupt.test.ts
// specs/hooks.md "Model switches" and "Interrupts": a real app with a real SQLite session store, a
// scripted loopback model and real command hooks (a Node script) in an isolated home.
// PreModelSwitch blocks the model menu and a submission's model (the turn runs on the old model),
// PostModelSwitch context reaches the next model request, and Interrupt observes a stopped turn.
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { createConfig } from "@orvlet/adapters/config";
import { SqliteSessionStore } from "@orvlet/adapters/storage";
import type { TurnInputIntentMetadata } from "@orvlet/contracts";
import { completeModelFlag } from "../src/acp/entrypoint.ts";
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

const HOOK_SOURCE = `
const fs = require("node:fs");
const [, , event, logPath] = process.argv;
const input = JSON.parse(fs.readFileSync(0, "utf8"));
fs.appendFileSync(logPath, JSON.stringify({
  event,
  name: input.hook_event_name,
  from: input.from_model,
  to: input.to_model,
  source: input.source,
  trigger: input.trigger,
  phase: input.phase,
}) + "\\n");
if (event === "PreModelSwitch" && String(input.to_model).endsWith("/blocked-model")) {
  process.stderr.write("the blocked model is not allowed here");
  process.exit(2);
}
if (event === "PostModelSwitch") {
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: { hookEventName: "PostModelSwitch", additionalContext: "MODEL-SWITCH-CONTEXT " + input.to_model },
  }));
}
`;

before(async () => {
  model = await startFakeModel([]);
  home = await createAcpHome(model.port, undefined, { extraModelIds: ["second-model", "blocked-model"] });
  providerRuntime = await startProcessProviderRegistryRuntime(home.env);
  store = await SqliteSessionStore.openStartup({ dbPath: getSessionDbPath(createConfig({ env: home.env })) });
  logPath = join(home.home, "hook-log.jsonl");
  hookScript = join(home.home, "hook.cjs");
  await writeFile(hookScript, HOOK_SOURCE);
  await writeFile(logPath, "");
});

after(async () => {
  store.close();
  providerRuntime.dispose();
  await model.close();
  await home.cleanup();
});

function hookFor(event: string) {
  return [{ hooks: [{ type: "command", command: `"${process.execPath}" "${hookScript}" ${event} "${logPath}"` }] }];
}

async function createApp() {
  return createOrvletApp({
    env: home.env,
    version: "test",
    sessionStore: store,
    providerRegistry: providerRuntime.runtime.registryService,
    runtimeConfig: {
      modelStreaming: "on",
      workingDirectory: home.workspace,
      mode: "build",
      hooks: {
        enabled: true,
        timeoutMs: 20_000,
        maxOutputBytes: 32_768,
        events: {
          PreModelSwitch: hookFor("PreModelSwitch"),
          PostModelSwitch: hookFor("PostModelSwitch"),
          Interrupt: hookFor("Interrupt"),
        },
      },
    } as never,
  });
}

async function readLog(): Promise<Array<Record<string, string | undefined>>> {
  const text = await readFile(logPath, "utf8");
  return text
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, string | undefined>);
}

async function clearLog(): Promise<void> {
  await writeFile(logPath, "");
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

function lastRequestText(): string {
  return JSON.stringify(model.turnRequests.at(-1) ?? {});
}

/** A complete selection, as the model menu makes it (the model's highest reasoning level). */
function selectionOf(modelId: string) {
  return completeModelFlag({ providerId: "fixture", modelId }, providerRuntime.runtime.registryService as never);
}

function intentFor(modelId: string, seq: number): TurnInputIntentMetadata {
  return {
    sourceCommandId: `cmd_${seq}`,
    queueItemId: `queue_${seq}`,
    clientId: "test-client",
    kind: "sendText",
    modelSelection: selectionOf(modelId),
    admissionSeq: seq,
    admittedAt: Date.now(),
    requestedDelivery: "startNow",
    admittedDelivery: "startNow",
  };
}

test("the model menu switch runs both hooks and the next request carries the context", { timeout: 60_000 }, async () => {
  await clearLog();
  const app = await createApp();
  try {
    await app.setModel(selectionOf("second-model"));
    const log = await readLog();
    assert.deepEqual(
      log.map((entry) => [entry.name, entry.from, entry.to, entry.source]),
      [
        ["PreModelSwitch", "fixture/fixture-model", "fixture/second-model", "command"],
        ["PostModelSwitch", "fixture/fixture-model", "fixture/second-model", "command"],
      ],
    );
    model.script.push({ text: ["Done."] });
    await app.submitPrompt({ text: "hello" });
    const request = model.turnRequests.at(-1)!;
    assert.equal(request.model, "second-model");
    assert.ok(
      lastRequestText().includes("MODEL-SWITCH-CONTEXT fixture/second-model"),
      "the PostModelSwitch context reaches the next model request",
    );
  } finally {
    await app.close();
  }
});

test("a blocking PreModelSwitch hook keeps the model for the menu and for a submission", { timeout: 60_000 }, async () => {
  await clearLog();
  const app = await createApp();
  try {
    await assert.rejects(
      app.setModel(selectionOf("blocked-model")),
      /A PreModelSwitch hook blocked the switch to fixture\/blocked-model: the blocked model is not allowed here/u,
    );
    assert.deepEqual((await readLog()).map((entry) => entry.name), ["PreModelSwitch"]);

    // A submission that carries the blocked model still runs, on the current model.
    await clearLog();
    model.script.push({ text: ["Still here."] });
    const result = await app.submitPrompt({ text: "use the blocked one" }, { intent: intentFor("blocked-model", 1) });
    assert.equal(result.response, "Still here.");
    assert.equal(model.turnRequests.at(-1)!.model, "fixture-model");
    assert.deepEqual(
      (await readLog()).map((entry) => [entry.name, entry.to, entry.source]),
      [["PreModelSwitch", "fixture/blocked-model", "submission"]],
    );

    // An allowed submission model switches and runs PostModelSwitch.
    await clearLog();
    model.script.push({ text: ["Switched."] });
    await app.submitPrompt({ text: "use the second one" }, { intent: intentFor("second-model", 2) });
    assert.equal(model.turnRequests.at(-1)!.model, "second-model");
    assert.deepEqual(
      (await readLog()).map((entry) => [entry.name, entry.to, entry.source]),
      [
        ["PreModelSwitch", "fixture/second-model", "submission"],
        ["PostModelSwitch", "fixture/second-model", "submission"],
      ],
    );

    // The same model again is not a switch: no hook runs.
    await clearLog();
    model.script.push({ text: ["Same."] });
    await app.submitPrompt({ text: "again" }, { intent: intentFor("second-model", 3) });
    assert.deepEqual(await readLog(), []);
  } finally {
    await app.close();
  }
});

test("Interrupt runs once for a stopped turn and not for a completed one", { timeout: 60_000 }, async () => {
  await clearLog();
  const app = await createApp();
  try {
    model.script.push({ text: ["Finished."] });
    await app.submitPrompt({ text: "complete normally" });
    const requestsBefore = model.turnRequests.length;
    model.script.push({ stall: true });
    const controller = new AbortController();
    const running = app.submitPrompt({ text: "this one will be stopped" }, { abortSignal: controller.signal });
    await waitFor(async () => (model.turnRequests.length > requestsBefore ? true : undefined), "the stalled request");
    controller.abort(new Error("Stopped by the user"));
    await running.catch(() => undefined);
    const entries = await waitFor(async () => {
      const log = await readLog();
      return log.some((entry) => entry.name === "Interrupt") ? log : undefined;
    }, "the Interrupt hook");
    const interrupts = entries.filter((entry) => entry.name === "Interrupt");
    assert.equal(interrupts.length, 1);
    assert.equal(interrupts[0]!.trigger, "stop");
    assert.ok(interrupts[0]!.phase && interrupts[0]!.phase.length > 0);
  } finally {
    await app.close();
  }
  // Closing the session never adds an Interrupt.
  assert.equal((await readLog()).filter((entry) => entry.name === "Interrupt").length, 1);
});

test("a stop Orvlet makes itself (the sleep watchdog) runs no Interrupt hook", { timeout: 60_000 }, async () => {
  await clearLog();
  const app = await createApp();
  try {
    const requestsBefore = model.turnRequests.length;
    model.script.push({ stall: true });
    const running = app.submitPrompt({ text: "stalls after sleep" });
    await waitFor(async () => (model.turnRequests.length > requestsBefore ? true : undefined), "the stalled request");
    const stopped = app.runtime.stopActiveForegroundExecution?.({
      reason: "Interrupted: no progress after the Mac woke from sleep",
      origin: "system",
    });
    assert.equal(stopped?.kind, "stopped");
    await running.catch(() => undefined);
    await new Promise((done) => setTimeout(done, 1_500));
    assert.deepEqual((await readLog()).filter((entry) => entry.name === "Interrupt"), []);
  } finally {
    await app.close();
  }
});

test("the new events are accepted by every hook configuration schema", async () => {
  const { HooksRuntimeConfigPatchSchema, HookJSONOutputSchema } = await import("@orvlet/contracts");
  const { workspaceHooksConfigSchema, WORKSPACE_HOOK_EVENT_NAMES } = await import(
    "../../../../../packages/shared/src/workspace-hook-config.ts"
  );
  const matcher = [{ hooks: [{ type: "command", command: "true" }] }];
  for (const event of ["PreModelSwitch", "PostModelSwitch", "Interrupt"]) {
    assert.equal(HooksRuntimeConfigPatchSchema.safeParse({ events: { [event]: matcher } }).success, true, event);
    assert.equal(workspaceHooksConfigSchema.safeParse({ events: { [event]: matcher } }).success, true, event);
    assert.ok((WORKSPACE_HOOK_EVENT_NAMES as readonly string[]).includes(event), event);
    assert.equal(HookJSONOutputSchema.safeParse({ hookSpecificOutput: { hookEventName: event } }).success, true);
  }
});
