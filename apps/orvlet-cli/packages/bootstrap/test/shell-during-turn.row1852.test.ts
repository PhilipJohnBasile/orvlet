// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/shell-during-turn.row1852.test.ts
// Row 1852 (specs/composer-context-references.md, "While a turn is running"): a `!command` typed during a
// running turn executes alongside it, through the executor, without cancelling the turn, and its output
// joins the model's context at the next request boundary (or the next turn).
import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { SessionEventType, type SessionEvent } from "@orvlet/contracts";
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

before(async () => {
  model = await startFakeModel([]);
  home = await createAcpHome(model.port);
  providerRuntime = await startProcessProviderRegistryRuntime(home.env);
  store = await SqliteSessionStore.openStartup({ dbPath: getSessionDbPath(createConfig({ env: home.env })) });
});

after(async () => {
  store.close();
  providerRuntime.dispose();
  await model.close();
  await home.cleanup();
});

async function openApp() {
  return createOrvletApp({
    env: home.env,
    version: "test",
    sessionStore: store,
    providerRegistry: providerRuntime.runtime.registryService,
    runtimeConfig: { mode: "yolo", modelStreaming: "on", workingDirectory: home.workspace },
  });
}

async function waitForActiveTurn(app: Awaited<ReturnType<typeof openApp>>): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!(app.runtime as unknown as { activeTurn?: unknown }).activeTurn) {
    if (Date.now() > deadline) throw new Error("The turn never started.");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const requestText = (index: number): string => JSON.stringify(model.turnRequests[index] ?? {});

test("a !command runs alongside the turn, the turn is not cancelled, and the output joins the next request", { timeout: 120_000 }, async () => {
  model.script.splice(0, model.script.length,
    { toolCall: { id: "call_model_tool", name: "Bash", arguments: { command: "echo model-tool-output", description: "model step" } }, delayMs: 1500 },
    { text: ["Finished the work."] },
  );
  model.turnRequests.length = 0;
  const events: SessionEvent[] = [];
  const app = await openApp();
  try {
    const turn = app.submitPrompt({ text: "do the work" }, { onEvent: (event) => void events.push(event) });
    await waitForActiveTurn(app);
    const side = await app.runtime.runShellCommandDuringTurn("echo side-shell-output-7731");
    assert.equal(side.status, "ran");
    assert.match(side.status === "ran" ? side.text : "", /side-shell-output-7731/u);
    assert.equal((app.runtime as unknown as { activeTurn?: unknown }).activeTurn !== undefined, true, "the turn is still running after the command");
    assert.deepEqual(await app.runtime.runShellCommandDuringTurn("echo one\necho two"), {
      status: "not_run",
      reason: "Use a one-line command of at most 4000 characters.",
    });
    const result = await turn;
    assert.equal(result.response, "Finished the work.", "the turn completed; the command did not cancel it");
    assert.ok(model.turnRequests.length >= 2, "the model was asked again after its tool call");
    assert.doesNotMatch(requestText(0), /side-shell-output-7731/u, "the first request was already sent");
    const second = requestText(1);
    assert.match(second, /side-shell-output-7731/u, "the next request carries the output");
    assert.match(second, /while you were working/u);
    const sideId = side.status === "ran" ? side.toolCallId : "";
    const sideEvents = events.filter((event) => (event.payload as { toolCallId?: string }).toolCallId === sideId).map((event) => event.type);
    assert.ok(sideEvents.includes(SessionEventType.ToolCallResult), "the live Bash row events were emitted through the executor");
  } finally {
    await app.close();
  }
});

test("with no tool boundary left the output joins the next turn instead", { timeout: 120_000 }, async () => {
  model.script.splice(0, model.script.length,
    { text: ["Slow ", "answer ", "text."], delayMs: 400 },
    { text: ["Second answer."] },
  );
  model.turnRequests.length = 0;
  const app = await openApp();
  try {
    const turn = app.submitPrompt({ text: "first message" });
    await waitForActiveTurn(app);
    const side = await app.runtime.runShellCommandDuringTurn("echo late-output-5520");
    assert.equal(side.status, "ran");
    assert.equal((await turn).response, "Slow answer text.");
    assert.doesNotMatch(requestText(0), /late-output-5520/u);
    const next = await app.submitPrompt({ text: "second message" });
    assert.equal(next.response, "Second answer.");
    assert.match(requestText(1), /late-output-5520/u, "the second turn's request carries the earlier output");
  } finally {
    await app.close();
  }
});

test("without a running turn the command is not taken (the caller submits it as a normal message)", { timeout: 60_000 }, async () => {
  const app = await openApp();
  try {
    assert.deepEqual(await app.runtime.runShellCommandDuringTurn("echo idle"), { status: "no_active_turn" });
  } finally {
    await app.close();
  }
});
