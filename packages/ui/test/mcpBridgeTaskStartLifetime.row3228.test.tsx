import "./domGlobals.js";
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import type { IdeContext } from "@orvlet/shared";
import type { CommandAck, CommandEnvelope } from "@orvlet/shared/orvlet-protocol-v4";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { V4ConversationContext, type V4ConversationContextValue } from "../src/v4/V4ConversationContext.js";
import { TaskStartWorker } from "../src/mcp-bridge/McpBridgeConversationWorkers.js";

const view = { providers: [{ providerId: "apple", models: [{ modelId: "foundation", config: {
  enabled: true, optionSpecs: { reasoningLevel: { values: ["disabled"] } },
} }] }] };
const ide = (): IdeContext => ({ app: "IDE", activeFile: "file.ts", openFiles: ["file.ts"] });

async function mount() {
  let resolve!: (value: typeof view) => void;
  const pending = new Promise<typeof view>((done) => { resolve = done; });
  let lookups = 0;
  const services = { modelSelectionService: { getView: () => { lookups++; return pending; } } } as unknown as IServiceAccessor;
  const commands: CommandEnvelope[] = [], responses: unknown[] = [];
  const sendCommand = async (command: CommandEnvelope) => {
    commands.push(command);
    return { commandId: command.commandId, status: "accepted", result: { type: "createSession", sessionId: "created" } } as CommandAck;
  };
  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.appendChild(container);
  const root = createRoot(container);
  let unmounted = false;
  const render = async (context = ide(), send = sendCommand) => act(async () => {
    root.render(<ServiceProvider services={services}><V4ConversationContext.Provider value={{ sendCommand: send } as unknown as V4ConversationContextValue}>
      <TaskStartWorker workspace="/work/project" prompt="Create task" mode="ask" context={context} provider="apple" model="foundation" respond={(outcome) => { responses.push(outcome); }} />
    </V4ConversationContext.Provider></ServiceProvider>);
  });
  const unmount = async () => { if (!unmounted) { unmounted = true; await act(async () => root.unmount()); container.remove(); } };
  return { render, unmount, resolve: () => act(async () => { resolve(view); }), commands, responses, lookups: () => lookups };
}

test("fresh equivalent IDE context cannot abandon a pending model resolution", async () => {
  const h = await mount();
  try {
    await h.render();
    await h.render(JSON.parse(JSON.stringify(ide())) as IdeContext);
    await h.resolve();
    assert.equal(h.commands.length, 1);
    assert.equal(h.responses.length, 1);
    const command = h.commands[0]!;
    assert.equal(command.type, "createSession");
    assert.deepEqual(command.payload.firstInput?.modelSelection, { providerId: "apple", modelId: "foundation", options: { reasoningLevel: "disabled" } });
    assert.match(command.payload.firstInput?.text ?? "", /file\.ts/u);
    await h.render();
    assert.equal(h.commands.length, 1);
    assert.equal(h.responses.length, 1);
  } finally { await h.unmount(); }
});

test("unmount before model resolution prevents late command dispatch", async () => {
  const h = await mount();
  await h.render();
  await h.unmount();
  await h.resolve();
  assert.equal(h.commands.length, 0);
  assert.equal(h.responses.length, 0);
});

test("a replacement owner retries unresolved work without dispatching through the old port", async () => {
  const h = await mount();
  let newCommands = 0;
  try {
    await h.render();
    await h.render(ide(), async (command) => {
      newCommands++;
      return { commandId: command.commandId, status: "accepted", result: { type: "createSession", sessionId: "new-owner" } } as CommandAck;
    });
    await h.resolve();
    assert.equal(h.lookups(), 2);
    assert.equal(h.commands.length, 0);
    assert.equal(newCommands, 1);
    assert.equal(h.responses.length, 1);
  } finally { await h.unmount(); }
});

test("admitted IDE context is copied before awaiting model resolution", async () => {
  const h = await mount(), context = ide();
  try {
    await h.render(context);
    context.activeFile = "mutated.ts";
    context.openFiles[0] = "mutated.ts";
    await h.resolve();
    assert.equal(h.commands.length, 1);
    assert.match(h.commands[0]!.payload.firstInput?.text ?? "", /file\.ts/u);
    assert.doesNotMatch(h.commands[0]!.payload.firstInput?.text ?? "", /mutated\.ts/u);
  } finally { await h.unmount(); }
});
