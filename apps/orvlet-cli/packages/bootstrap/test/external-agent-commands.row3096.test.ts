// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/external-agent-commands.row3096.test.ts
// (loads the built @orvlet/core: build it first after changes). Row 3096: the real app binds a fake
// ACP agent, receives a setup announcement that precedes session/new's result, and projects the
// commands into session events. A same-agent-id switch is a new binding generation and clears the
// previous session's list before the replacement announces its own.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath } from "node:url";
import { SessionEventType, type SessionEvent } from "@orvlet/contracts";
import { createOrvletApp } from "../src/app/create-app.ts";
import { startProcessProviderRegistryRuntime } from "../src/app/process-provider-registry-runtime.ts";
import type { OrvletApp } from "../src/app/types.ts";
import { ProductProjection } from "../src/orvlet-protocol-v4/product-projection.ts";
import { createAcpHome, type AcpHome } from "./acp-harness.ts";
import { startScriptedModel, type ScriptedModel } from "./v4-host-harness.ts";

const FAKE_AGENT = fileURLToPath(new URL("../../adapters/test/fixtures/fake-acp-agent.mjs", import.meta.url));

let home: AcpHome;
let model: ScriptedModel;
let providerRuntime: Awaited<ReturnType<typeof startProcessProviderRegistryRuntime>>;

before(async () => {
  model = await startScriptedModel(() => ({ text: "Done." }));
  home = await createAcpHome(model.port);
  await writeFile(
    join(home.home, ".orvlet", "cli", "external-agents.json"),
    JSON.stringify({
      version: 1,
      agents: [
        {
          id: "row3096",
          title: "Row3096 alpha",
          command: process.execPath,
          args: [FAKE_AGENT],
          envValues: { FAKE_ACP_SETUP_COMMANDS: "1" },
        },
      ],
    }),
  );
  providerRuntime = await startProcessProviderRegistryRuntime(home.env);
});

after(async () => {
  providerRuntime.dispose();
  await model.close();
  await home.cleanup();
});

async function createApp(): Promise<OrvletApp> {
  return createOrvletApp({
    env: { ...home.env },
    version: "test",
    providerRegistry: providerRuntime.runtime.registryService,
    permissionBroker: { requestPermission: async () => ({ decision: "allow", reason: "Approved once" }) },
    runtimeConfig: { mode: "build", modelStreaming: "on", workingDirectory: home.workspace },
  });
}

interface BindingView {
  id: string;
  title: string;
  bindingGeneration?: number;
  commands?: Array<{ name: string; description: string; inputHint?: string }>;
  options?: unknown[];
  selectedOptions?: Record<string, string>;
}

function bindingViews(events: readonly SessionEvent[]): BindingView[] {
  return events
    .filter((event) => event.type === SessionEventType.ExternalAgentChanged)
    .map((event) => (event.payload as { externalAgent: BindingView | null }).externalAgent)
    .filter((binding): binding is BindingView => Boolean(binding));
}

function projectedBinding(events: readonly SessionEvent[], sessionId: string): BindingView | undefined {
  const projection = new ProductProjection(sessionId, "row3096");
  for (const event of events) projection.applyEvent(event);
  return projection.getSnapshot().config.externalAgent as BindingView | undefined;
}

function commandEvents(events: readonly SessionEvent[]) {
  return events
    .filter((event) => event.type === SessionEventType.ExternalAgentCommandsChanged)
    .map((event) => event.payload as {
      agentId: string;
      bindingGeneration: number;
      commands: Array<{ name: string; description: string }>;
    });
}

test("a task's setup commands reach the binding events and a live catalog replaces them", { timeout: 90_000 }, async () => {
  const app = await createApp();
  const events: SessionEvent[] = [];
  app.runtime.subscribeEvents({ onSessionEvent: (event) => events.push(event) });
  try {
    await app.switchExternalAgent!({ agentId: "row3096", useWorktree: false });
    assert.deepEqual(bindingViews(events).at(-1), {
      id: "row3096",
      title: "Row3096 alpha",
      bindingGeneration: 1,
      commands: [],
      options: [],
      selectedOptions: {},
    });

    const first = await app.submitPrompt({ text: "hello" });
    assert.equal(first.response, "Hello world.");
    const announced = bindingViews(events).at(-1)!;
    assert.equal(announced.bindingGeneration, 1);
    assert.deepEqual(
      announced.commands?.map((command) => [command.name, command.inputHint]),
      [["setup", "target"], ["$setup-skill", undefined]],
    );
    // A later live announcement (between setup and the next binding change) is projected too.
    const live = await app.submitPrompt({ text: "commands-live" });
    assert.equal(live.response, "catalog live");
    const liveDeadline = Date.now() + 5_000;
    while (
      !commandEvents(events).some(
        (event) =>
          event.bindingGeneration === 1 &&
          event.commands.some((command) => command.name === "live"),
      ) &&
      Date.now() < liveDeadline
    ) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(
      commandEvents(events).some(
        (event) =>
          event.bindingGeneration === 1 &&
          event.commands.some((command) => command.name === "live"),
      ),
      "the live command event carries the same binding generation",
    );
    assert.ok(
      commandEvents(events).every((event) =>
        event.commands.every((command) => !command.name.startsWith("foreign")),
      ),
      "an unrelated session's announcement never reaches the task",
    );
    assert.deepEqual(
      projectedBinding(events, String(app.sessionId))?.commands?.map((command) => command.name),
      ["live", "$live-skill"],
      "the public conversation snapshot carries the live catalog",
    );

    // Choosing the current agent again is not a replacement: the existing process/session and its
    // live catalog stay exactly as they are (a replaced session is covered by the runtime test).
    const currentPort = app.externalAgent;
    const bindingCount = bindingViews(events).length;
    await app.switchExternalAgent!({ agentId: "row3096", useWorktree: false });
    assert.equal(app.externalAgent, currentPort);
    assert.equal(bindingViews(events).length, bindingCount);

    await app.switchExternalAgent!(null);
    assert.equal(
      (events.filter((event) => event.type === SessionEventType.ExternalAgentChanged).at(-1)!.payload as {
        externalAgent: unknown;
      }).externalAgent,
      null,
    );
  } finally {
    await app.close?.();
  }
});
