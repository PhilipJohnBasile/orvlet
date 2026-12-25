// Per-chat MCP connector actions and the sequential reconnect of every live task (row 2069). Run:
// pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/mcpChatControls.row2069.test.tsx
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { act, createElement } from "react";
import { JSDOM } from "jsdom";

registerHooks({
  load(url, context, nextLoad) {
    if (/\.(png|jpe?g|gif|webp|svg)(\?.*)?$/u.test(url)) {
      return { format: "module", source: `export default ${JSON.stringify(url)};`, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});
const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost", pretendToBeVisual: true });
for (const name of ["window", "document", "navigator", "HTMLElement", "Node", "KeyboardEvent", "MouseEvent", "Event", "MutationObserver", "Element", "Text", "localStorage", "IS_REACT_ACT_ENVIRONMENT", "getComputedStyle"]) {
  Object.defineProperty(globalThis, name, {
    configurable: true,
    writable: true,
    value: name === "IS_REACT_ACT_ENVIRONMENT" ? true : (dom.window as unknown as Record<string, unknown>)[name],
  });
}
const { createRoot } = await import("react-dom/client");
const { connectorRowActions, connectorToggleLabel, reconnectAllLiveTasks, needsSignIn } = await import("../src/session-info/connectorActions.js");
const { SessionInfoConnectorsBody } = await import("../src/session-info/SessionInfoConnectors.js");
const { collectLiveTaskTargets } = await import("../src/settings/McpReconnectOpenTasks.js");

test("rows offer Disable or Enable for this chat; failed servers add Reconnect and Edit; OAuth adds Sign in", () => {
  assert.deepEqual(connectorRowActions({ status: "connected", enabledForChat: true }), ["toggle"]);
  assert.deepEqual(connectorRowActions({ status: "failed", enabledForChat: true }), ["toggle", "reconnect", "edit"]);
  assert.deepEqual(connectorRowActions({ status: "failed", enabledForChat: true, failureKind: "not_authenticated" }), ["toggle", "sign-in", "edit"]);
  assert.deepEqual(connectorRowActions({ status: "untrusted", enabledForChat: true }), ["toggle", "edit"]);
  assert.deepEqual(connectorRowActions({ status: "failed", enabledForChat: false }), ["toggle"], "a server off for this chat offers only Enable");
  assert.equal(needsSignIn({ hasAuthorization: true }), true);
  assert.equal(connectorToggleLabel(true), "Disable in this chat");
  assert.equal(connectorToggleLabel(false), "Enable in this chat");
});

test("reconnecting for every live task runs one workspace at a time and names failed tasks by title", async () => {
  const order: string[] = [];
  const result = await reconnectAllLiveTasks(
    [
      { title: "Fix login", workspacePath: "/p/a" },
      { title: "Write docs", workspacePath: "/p/a" },
      { title: "Port API", workspacePath: "/p/b" },
      { title: "  ", workspacePath: "/p/c", workspaceIdentity: "ssh://h/p/c" },
    ],
    async (workspace) => {
      order.push(workspace.workspaceIdentity ?? workspace.workspacePath);
      if (workspace.workspacePath === "/p/a") return ["broken-peer"];
      if (workspace.workspacePath === "/p/c") throw new Error("server down");
    },
  );
  assert.deepEqual(order, ["/p/a", "/p/b", "ssh://h/p/c"], "one connect per workspace identity, in order");
  assert.equal(result.attempted, 4);
  assert.deepEqual(result.failures, [
    "Fix login: broken-peer did not reconnect",
    "Write docs: broken-peer did not reconnect",
    "Untitled task: server down",
  ]);
});

test("live tasks are the local running, starting or waiting ones", () => {
  const sessions = (phase: string, extra: Record<string, unknown> = {}) => ({ title: phase, phase, hasBackgroundWork: false, ...extra });
  const targets = collectLiveTaskTargets([
    { workspacePath: "/p/a", sessions: [sessions("running"), sessions("completedSuccess"), sessions("completedSuccess", { hasBackgroundWork: true }), sessions("prewarming")] },
    { workspacePath: "/p/remote", endpointKey: "remote-1", sessions: [sessions("running")] },
  ] as never);
  assert.deepEqual(targets.map((target) => target.title), ["running", "completedSuccess", "prewarming"]);
});

test("the Session info connector rows run their actions and show a failure", async () => {
  const calls: string[] = [];
  const connectors = {
    available: true,
    error: false,
    statuses: { fs: { status: "connected" }, github: { status: "failed", failureKind: "not_authenticated" }, db: { status: "failed" } },
    rows: [
      { name: "db", enabled: true, status: "failed" },
      { name: "fs", enabled: true, status: "connected" },
      { name: "github", enabled: false, status: "failed" },
    ],
  };
  const container = dom.window.document.createElement("div");
  dom.window.document.body.append(container);
  act(() => {
    createRoot(container).render(
      createElement(SessionInfoConnectorsBody as never, {
        connectors,
        taskToolCounts: new Map(),
        handlers: {
          onToggle: async (server: string, enabled: boolean) => {
            calls.push(`toggle:${server}:${enabled}`);
            if (server === "fs") throw new Error("could not save");
          },
          onReconnect: async () => void calls.push("reconnect"),
          onOpenSettings: () => void calls.push("settings"),
        },
      }),
    );
  });
  const actionsOf = (name: string) => [...container.querySelectorAll(`[data-connector='${name}'] [data-connector-action]`)].map((node) => node.getAttribute("data-connector-action"));
  assert.deepEqual(actionsOf("db"), ["toggle", "reconnect", "edit"]);
  assert.deepEqual(actionsOf("fs"), ["toggle"]);
  assert.deepEqual(actionsOf("github"), ["toggle"], "off for this chat: only Enable");
  const click = (selector: string) =>
    act(async () => {
      container.querySelector<HTMLElement>(selector)!.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
    });
  await click("[data-connector='db'] [data-connector-action='reconnect']");
  await click("[data-connector='db'] [data-connector-action='edit']");
  await click("[data-connector='github'] [data-connector-action='toggle']");
  assert.deepEqual(calls, ["reconnect", "settings", "toggle:github:true"]);
  await click("[data-connector='fs'] [data-connector-action='toggle']");
  assert.match(container.querySelector("[role='alert']")?.textContent ?? "", /could not save/);
});

test("row 2069: a disconnected server (exited after start) offers Reconnect", () => {
  assert.deepEqual(connectorRowActions({ status: "disconnected", enabledForChat: true }), ["toggle", "reconnect", "edit"]);
  assert.deepEqual(connectorRowActions({ status: "disconnected", enabledForChat: false }), ["toggle"]);
});
