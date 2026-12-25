import assert from "node:assert/strict";
import { test } from "node:test";
import { McpAppBridgeHost, type JsonRpcMessage, type McpAppBridgePorts } from "../src/artifacts/mcpAppBridge.js";
import { McpAppInstanceStore } from "../src/artifacts/mcpAppInstanceStore.js";
import { createMcpAppNegotiatedPorts, type McpAppConfirm } from "../src/artifacts/mcpAppNegotiatedPorts.js";
import { mcpAppLiveLayer, pipBounds } from "../src/artifacts/mcpAppLiveInstances.js";
import type { ArtifactSidePaneTab, McpAppArtifactTarget } from "../src/artifacts/artifactSidePaneTab.js";

function rig(options: { confirm?: McpAppConfirm; pip?: boolean; taskId?: string | null } = {}) {
  const clock = { now: 1_000_000 };
  const timers: Array<{ at: number; run: () => void; live: boolean }> = [];
  const inbox: JsonRpcMessage[] = [];
  const applied: string[] = [];
  const notices: string[] = [];
  const store = new McpAppInstanceStore(() => "m");
  const stateful = {
    instance: {
      workspaceKey: "/w",
      remoteSessionId: null,
      taskId: options.taskId === undefined ? "task-1" : options.taskId,
      toolCallId: "call-1",
      serverName: "fixture",
      resourceUri: "ui://fixture/a",
    },
    modelContextWorkspacePath: "/w",
  };
  const mountId = store.attach(stateful.instance, "rev");
  const negotiated = createMcpAppNegotiatedPorts({
    stateful,
    mountId,
    serverName: "fixture",
    confirm: options.confirm ?? (async () => "allowed"),
    applyDisplayMode: () => {},
    ...(options.pip === false ? {} : { applyPip: (mode: "inline" | "pip") => applied.push(mode) }),
    notice: (message) => notices.push(message),
    store,
  });
  const ports: McpAppBridgePorts = {
    serverName: "fixture",
    toolName: "t",
    hostVersion: "test",
    theme: "light",
    isAppCallableTool: () => true,
    callTool: async () => ({ content: [] }),
    readResource: async (uri) => ({ contents: [{ uri, text: "" }] }),
    confirmOpenLink: async () => true,
    openLink: () => {},
    suggestMessage: () => {},
    onSizeChanged: () => {},
    log: () => {},
    post: (message) => inbox.push(message),
    negotiated,
    now: () => clock.now,
    schedule: (run, ms) => {
      const timer = { at: clock.now + ms, run, live: true };
      timers.push(timer);
      return () => {
        timer.live = false;
      };
    },
  };
  const host = new McpAppBridgeHost(ports, { input: { final: true }, result: { content: [] } });
  const send = (message: Record<string, unknown>) => host.receive(JSON.stringify({ jsonrpc: "2.0", ...message }));
  const advance = (ms: number) => {
    clock.now += ms;
    for (const timer of timers) if (timer.live && timer.at <= clock.now) { timer.live = false; timer.run(); }
  };
  const methods = () => inbox.filter((m) => m.method).map((m) => m.method);
  const partials = () => inbox.filter((m) => m.method === "ui/notifications/tool-input-partial");
  return { host, inbox, applied, notices, send, advance, clock, methods, partials };
}

test("row 1961: pip is announced for task apps, asked, applied and reported to the app", async () => {
  const r = rig();
  await r.send({ id: 1, method: "ui/initialize", params: {} });
  const init = r.inbox.find((m) => m.id === 1)!.result as { hostContext: { availableDisplayModes: string[] } };
  assert.deepEqual(init.hostContext.availableDisplayModes, ["inline", "fullscreen", "pip"]);
  await r.send({ id: 2, method: "ui/request-display-mode", params: { mode: "pip" } });
  assert.deepEqual(r.inbox.find((m) => m.id === 2)!.result, { mode: "pip" });
  assert.deepEqual(r.applied, ["pip"]);
  const changed = r.inbox.filter((m) => m.method === "ui/notifications/host-context-changed");
  assert.deepEqual(changed.at(-1)!.params, { displayMode: "pip" });
  // The user returns or closes the panel: the app is told, nothing is applied again.
  r.host.hostEndedPip();
  assert.deepEqual(r.inbox.filter((m) => m.method === "ui/notifications/host-context-changed").at(-1)!.params, { displayMode: "inline" });
  assert.deepEqual(r.applied, ["pip"]);
  r.host.hostEndedPip();
  assert.equal(r.inbox.filter((m) => m.method === "ui/notifications/host-context-changed").length, 2, "no duplicate");
  // The app asking for inline while in pip returns it through the port.
  await r.send({ id: 3, method: "ui/request-display-mode", params: { mode: "pip" } });
  await r.send({ id: 4, method: "ui/request-display-mode", params: { mode: "inline" } });
  assert.deepEqual(r.applied, ["pip", "pip", "inline"]);
  assert.equal(r.host.currentDisplayMode, "inline");
});

test("row 1961: a declined pip prompt keeps inline; apps without a task or port are refused", async () => {
  const declined = rig({ confirm: async () => "declined" });
  await declined.send({ id: 1, method: "ui/initialize", params: {} });
  await declined.send({ id: 2, method: "ui/request-display-mode", params: { mode: "pip" } });
  assert.deepEqual(declined.inbox.find((m) => m.id === 2)!.result, { mode: "inline" });
  assert.deepEqual(declined.applied, []);
  assert.match(declined.notices.at(-1)!, /floating panel was declined/i);

  for (const refused of [rig({ taskId: null }), rig({ pip: false })]) {
    await refused.send({ id: 1, method: "ui/initialize", params: {} });
    await refused.send({ id: 2, method: "ui/request-display-mode", params: { mode: "pip" } });
    assert.deepEqual(refused.inbox.find((m) => m.id === 2)!.result, { mode: "inline" });
    assert.match(refused.notices.at(-1)!, /does not support/);
    assert.deepEqual(refused.applied, []);
  }
});

test("row 1961: the live layer moves one instance into the floating panel and back", () => {
  mcpAppLiveLayer.reset();
  const tab = { id: "tab-1", taskId: "task-1", workspaceKey: "/w" } as unknown as ArtifactSidePaneTab;
  const target = { kind: "mcp-app", toolCallId: "call-1", serverName: "s", resourceUri: "ui://s/a" } as unknown as McpAppArtifactTarget;
  mcpAppLiveLayer.retain(tab, target);
  const placement = () => mcpAppLiveLayer.getSnapshot().instances[0]!.placement;
  mcpAppLiveLayer.setPlacement("tab-1", "inline");
  mcpAppLiveLayer.setPip("tab-1", true);
  assert.equal(placement(), "pip");
  assert.equal(mcpAppLiveLayer.returnPlacement("tab-1"), "inline");
  mcpAppLiveLayer.setPip("tab-1", false);
  assert.equal(placement(), "inline");
  mcpAppLiveLayer.setPip("tab-1", true);
  mcpAppLiveLayer.closePip("tab-1");
  assert.equal(placement(), "panel");
  assert.equal(mcpAppLiveLayer.getSnapshot().instances.length, 1, "closing the panel does not end the page");
  mcpAppLiveLayer.reset();
  const small = pipBounds({ innerWidth: 300, innerHeight: 200 });
  assert.ok(small.left >= 0 && small.top >= 0 && small.width <= 300 && small.height <= 200);
  const big = pipBounds({ innerWidth: 1200, innerHeight: 800 });
  assert.equal(big.left + big.width + 16, 1200);
  assert.equal(big.top + big.height + 16, 800);
});
