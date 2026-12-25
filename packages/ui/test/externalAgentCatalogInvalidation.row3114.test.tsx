import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import type { ExternalAgentListResult } from "@orvlet/shared/external-agents";
import type { OpenCodeServerStatus, OpenCodeServerView } from "@orvlet/shared/opencode-server";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { TabStoreProvider } from "../src/store/TabStoreProvider.js";
import { EXTERNAL_AGENTS_CHANGED_EVENT, useExternalAgentCatalog, type ExternalAgentCatalogState } from "../src/external-agents/useExternalAgentCatalog.js";
void testDom;

const operations: Array<{ name: string; initial: boolean; invoke: (state: ExternalAgentCatalogState) => Promise<OpenCodeServerView> }> = [
  { name: "save", initial: false, invoke: (state) => state.saveOpenCodeServer({ id: "opencode", url: "http://fixture.local", password: "fixture-only" }) },
  { name: "check", initial: true, invoke: (state) => state.testOpenCodeServer("opencode") },
  { name: "refresh", initial: true, invoke: (state) => state.refreshOpenCodeServer("opencode") },
  { name: "remove", initial: true, invoke: (state) => state.removeOpenCodeServer("opencode") },
];

async function mount(initial: boolean, reject = false) {
  let configured = initial;
  let revision = 0;
  const status = (): OpenCodeServerStatus => ({ configured, hasPassword: configured,
    support: configured ? "supported" : "unverified", message: `revision-${revision}`,
    ...(configured ? { url: "http://fixture.local", version: "2.2.5", line: "2" as const } : {}),
    planAgent: "plan", defaultAgent: "build" });
  const mutate = async (next: boolean): Promise<OpenCodeServerView> => {
    if (reject) throw new Error("Synthetic settings refusal");
    configured = next;
    revision += 1;
    return { status: status() };
  };
  const service = {
    listAgents: async (): Promise<ExternalAgentListResult> => ({ configPath: "fixture/external-agents.json", agents: [{
      id: "opencode", title: "OpenCode", source: "builtIn", installed: true, protocol: "acp",
      commandLine: "fixture-opencode acp", installHint: "Fixture only", env: [], openCodeServer: status(),
    }] }),
    getMcpTools: async () => ({ tools: {} }),
    saveOpenCodeServer: async () => mutate(true),
    testOpenCodeServer: async () => mutate(true),
    refreshOpenCodeServer: async () => mutate(true),
    removeOpenCodeServer: async () => mutate(false),
  };
  const states: Partial<Record<"settings" | "pane", ExternalAgentCatalogState>> = {};
  function Probe({ slot }: { slot: "settings" | "pane" }) {
    const state = useExternalAgentCatalog({});
    states[slot] = state;
    return <div data-testid={slot}>{state.result?.agents[0]?.openCodeServer?.message ?? "loading"}</div>;
  }
  const node = document.createElement("div");
  document.body.append(node);
  const root = createRoot(node);
  const services = { externalAgentService: service } as unknown as IServiceAccessor;
  await act(async () => {
    root.render(<ServiceProvider services={services}><TabStoreProvider><Probe slot="settings" /><Probe slot="pane" /></TabStoreProvider></ServiceProvider>);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  assert.equal(node.querySelector('[data-testid="pane"]')?.textContent, "revision-0");
  return { node, states, close: async () => { await act(async () => root.unmount()); node.remove(); } };
}

for (const operation of operations) {
  test(`OpenCode ${operation.name} refreshes a separately mounted pane catalog without secret event payload`, async () => {
    const fixture = await mount(operation.initial);
    const events: Event[] = [];
    const changed = (event: Event) => events.push(event);
    window.addEventListener(EXTERNAL_AGENTS_CHANGED_EVENT, changed);
    try {
      assert.ok(fixture.states.settings);
      await act(async () => { await operation.invoke(fixture.states.settings!); });
      assert.equal(fixture.node.querySelector('[data-testid="settings"]')?.textContent, "revision-1");
      assert.equal(fixture.node.querySelector('[data-testid="pane"]')?.textContent, "revision-1");
      assert.equal(fixture.states.pane?.result?.agents[0]?.openCodeServer?.configured, operation.name !== "remove");
      assert.equal(events.length, 1, "reads must not rebroadcast success notifications");
      assert.equal("detail" in events[0]!, false, "the signal must not carry credentials or configuration");
    } finally { window.removeEventListener(EXTERNAL_AGENTS_CHANGED_EVENT, changed); await fixture.close(); }
  });
}

test("a rejected server save leaves both mounted catalogs unchanged and sends no success event", async () => {
  const fixture = await mount(false, true);
  let events = 0;
  const changed = () => { events += 1; };
  window.addEventListener(EXTERNAL_AGENTS_CHANGED_EVENT, changed);
  try {
    await act(async () => {
      await assert.rejects(() => operations[0]!.invoke(fixture.states.settings!), /Synthetic settings refusal/u);
    });
    assert.equal(events, 0);
    assert.equal(fixture.node.querySelector('[data-testid="settings"]')?.textContent, "revision-0");
    assert.equal(fixture.node.querySelector('[data-testid="pane"]')?.textContent, "revision-0");
  } finally { window.removeEventListener(EXTERNAL_AGENTS_CHANGED_EVENT, changed); await fixture.close(); }
});

test("an open harness picker watches availability without bypassing its initial debounce", async (t) => {
  const listeners = new Set<() => void>();
  let reads = 0;
  const stale = Promise.withResolvers<void>();
  const service = {
    onDidChangeAvailability: (changed: () => void) => {
      listeners.add(changed);
      return { dispose: () => listeners.delete(changed) };
    },
    listAgents: async () => {
      const revision = ++reads;
      if (revision === 1) await stale.promise;
      return { agents: [], configPath: "catalog-" + revision };
    },
    getMcpTools: async () => ({ tools: {} }),
  };
  const services = { externalAgentService: service } as unknown as IServiceAccessor;
  const node = document.createElement("div");
  const root = createRoot(node);
  t.after(async () => { await act(async () => root.unmount()); });
  function Picker({ open }: { open: boolean }) {
    const state = useExternalAgentCatalog({ loadOnMount: false, watchAvailability: open });
    return <div>{state.result?.configPath ?? "none"}</div>;
  }
  const render = (open: boolean) => act(async () => {
    root.render(<ServiceProvider services={services}><TabStoreProvider><Picker open={open} /></TabStoreProvider></ServiceProvider>);
  });
  const notify = () => act(async () => { for (const changed of listeners) changed(); });

  await render(false);
  assert.equal(listeners.size, 0);
  await render(true);
  assert.equal(listeners.size, 1);
  assert.equal(reads, 0);
  await notify();
  assert.equal(reads, 1);
  await render(false);
  assert.equal(listeners.size, 0);
  await act(async () => stale.resolve());
  assert.equal(node.textContent, "none");
  await render(true);
  await notify();
  assert.equal(reads, 2);
  assert.equal(node.textContent, "catalog-2");
});
