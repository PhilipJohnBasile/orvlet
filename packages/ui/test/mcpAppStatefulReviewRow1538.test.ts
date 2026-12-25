// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/mcpAppStatefulReviewRow1538.test.ts
// Row 1538 review defects (specs/mcp-apps.md, "Stateful interactions and negotiated capabilities"),
// at the bridge, handler and window-store level with a protocol-only app client: the Include choice
// does not outlive ×, clearing or eviction; a prompt that was never shown is not reported as
// declined; declines back off; full screen ends before Orvlet asks; revocation by server, task and
// configuration drops context, state and mounts; forged console refusals cannot hide real ones; and
// app context shares the composer's selection budget.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  MCP_APP_ERRORS,
  McpAppBridgeHost,
  type JsonRpcMessage,
  type McpAppBridgePorts,
} from "../src/artifacts/mcpAppBridge.js";
import {
  EMPTY_MCP_APP_BLOCKED_ORIGINS,
  MCP_APP_MAX_BLOCKED_ORIGINS,
  recordMcpAppSandboxRefusal,
} from "../src/artifacts/mcpAppHostCapabilities.js";
import {
  MCP_APP_MAX_STAGED_CONTEXTS_PER_TASK,
  McpAppInstanceStore,
  mcpAppInstanceStore,
  type McpAppContextScope,
  type McpAppInstanceIdentity,
} from "../src/artifacts/mcpAppInstanceStore.js";
import {
  MCP_APP_PROMPT_COOLDOWN_MS,
  MCP_APP_PROMPT_MAX_DECLINES,
} from "../src/artifacts/mcpAppNegotiatedHandlers.js";
import {
  createMcpAppNegotiatedPorts,
  createMcpAppPromptAsker,
  type McpAppConfirm,
  type McpAppGuardedSave,
} from "../src/artifacts/mcpAppNegotiatedPorts.js";
import { watchMcpAppServerRevocation } from "../src/artifacts/mcpAppRevocation.js";
import { removeTaskFromTaskCaches } from "../src/lib/taskListMetaSync.js";
import { useConfirmDialogStore } from "../src/store/confirmDialogStore.js";
import { useMcpStore } from "../src/store/mcpStore.js";
import { mcpAppContextBudgetRefusal } from "../src/v4/composer/useComposerMcpAppContext.js";

const WORKSPACE = "/home/a/project";

function identity(overrides: Partial<McpAppInstanceIdentity> = {}): McpAppInstanceIdentity {
  return {
    workspaceKey: WORKSPACE,
    remoteSessionId: null,
    taskId: "task-1",
    toolCallId: "call-1",
    serverName: "fixture",
    resourceUri: "ui://fixture/counter",
    ...overrides,
  };
}

function scopeOf(id: McpAppInstanceIdentity): McpAppContextScope {
  return { workspaceKey: id.workspaceKey, remoteSessionId: id.remoteSessionId, taskId: id.taskId! };
}

interface Harness {
  inbox: JsonRpcMessage[];
  host: McpAppBridgeHost;
  store: McpAppInstanceStore;
  mountId: string;
  notices: string[];
  applied: string[];
  asked: string[];
  clock: { now: number };
  request(method: string, params?: unknown): Promise<JsonRpcMessage | undefined>;
}

function harness(options: {
  store?: McpAppInstanceStore;
  instance?: McpAppInstanceIdentity;
  confirm?: McpAppConfirm;
  saveFileGuarded?: McpAppGuardedSave;
  confirmOpenLink?: () => Promise<boolean>;
} = {}): Harness {
  const store = options.store ?? new McpAppInstanceStore(() => "m");
  const instance = options.instance ?? identity();
  const mountId = store.attach(instance, "rev-1");
  const inbox: JsonRpcMessage[] = [];
  const notices: string[] = [];
  const applied: string[] = [];
  const asked: string[] = [];
  const clock = { now: 1_000_000 };
  const confirm: McpAppConfirm = async (prompt) => {
    // What the app was told before Orvlet asked (full screen must already have ended).
    asked.push(`${prompt.title} [${applied.at(-1) ?? "inline"}]`);
    return options.confirm ? options.confirm(prompt) : "allowed";
  };
  const negotiated = createMcpAppNegotiatedPorts({
    stateful: { instance, modelContextWorkspacePath: WORKSPACE },
    mountId,
    serverName: "fixture",
    confirm,
    saveFileGuarded: options.saveFileGuarded ?? (async () => ({ success: true, path: "/tmp/x" })),
    applyDisplayMode: (mode) => applied.push(mode),
    notice: (message) => notices.push(message),
    store,
  });
  const ports: McpAppBridgePorts = {
    serverName: "fixture",
    toolName: "show_counter",
    hostVersion: "test",
    theme: "light",
    isAppCallableTool: () => true,
    callTool: async () => ({ content: [] }),
    readResource: async (uri) => ({ contents: [{ uri, text: "<p/>" }] }),
    confirmOpenLink: async (url) => {
      asked.push(`open ${url} [${applied.at(-1) ?? "inline"}]`);
      return options.confirmOpenLink ? options.confirmOpenLink() : false;
    },
    openLink: () => {},
    suggestMessage: () => {},
    onSizeChanged: () => {},
    log: () => {},
    post: (message) => inbox.push(message),
    negotiated,
    now: () => clock.now,
  };
  const host = new McpAppBridgeHost(ports, { input: {}, result: { content: [] } });
  let nextId = 1;
  return {
    inbox,
    host,
    store,
    mountId,
    notices,
    applied,
    asked,
    clock,
    async request(method, params = {}) {
      const id = nextId++;
      await host.receive(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
      return inbox.find((message) => message.id === id);
    },
  };
}

const text = (value: string) => ({ content: [{ type: "text", text: value }] });
const file = { contents: [{ type: "resource", resource: { uri: "ui://fixture/counter.txt", mimeType: "text/plain", text: "count=1" } }] };

test("the Include choice does not survive ×, clearing by the app or eviction by the per-task bound", async () => {
  const store = new McpAppInstanceStore(() => "m");
  const app = harness({ store });
  const scope = scopeOf(identity());
  await app.request("ui/update-model-context", text("reviewed"));
  const key = store.contextsFor(scope)[0]!.instanceKey;
  store.setIncluded(scope, key, true);

  // × removes it; the app's next update is new content the user has not reviewed.
  store.remove(scope, key);
  await app.request("ui/update-model-context", text("never reviewed after ×"));
  assert.equal(store.contextsFor(scope)[0]?.included, false, "× resets Include");

  // The app clears and sends again.
  store.setIncluded(scope, key, true);
  await app.request("ui/update-model-context", { content: [] });
  assert.deepEqual(store.contextsFor(scope), []);
  await app.request("ui/update-model-context", text("never reviewed after clearing"));
  assert.equal(store.contextsFor(scope)[0]?.included, false, "clearing resets Include");

  // Eviction by the four-per-task bound.
  store.setIncluded(scope, key, true);
  for (let index = 2; index <= MCP_APP_MAX_STAGED_CONTEXTS_PER_TASK + 1; index += 1) {
    const other = harness({ store, instance: identity({ toolCallId: `call-${index}` }) });
    await other.request("ui/update-model-context", text(`other ${index}`));
  }
  assert.equal(store.contextsFor(scope).some((entry) => entry.instanceKey === key), false, "evicted");
  await app.request("ui/update-model-context", text("never reviewed after eviction"));
  assert.equal(store.contextsFor(scope).find((entry) => entry.instanceKey === key)?.included, false, "eviction resets Include");

  // A newer update of an included, still staged context keeps the choice (the documented rule).
  store.setIncluded(scope, key, true);
  await app.request("ui/update-model-context", text("replacement"));
  assert.equal(store.contextsFor(scope).find((entry) => entry.instanceKey === key)?.included, true);
});

test("a prompt that was never shown is reported as not asked, never as the user's decline", async () => {
  // The real asker: another confirmation is open, so nothing is shown and nothing is replaced.
  const dialogs = useConfirmDialogStore;
  const other = dialogs.getState().requestConfirmation({ title: "Allow another tool?" });
  const ask = createMcpAppPromptAsker(dialogs);
  assert.equal(await ask({ title: "Show fixture's app full screen?", description: "d", confirmLabel: "Full screen" }), "busy");
  assert.equal(dialogs.getState().pendingRequest?.title, "Allow another tool?", "the open prompt is untouched");
  dialogs.getState().settleConfirmation(false);
  await other;
  const shown = ask({ title: "Save a file from fixture?", description: "d", confirmLabel: "Choose location…" });
  assert.equal(dialogs.getState().pendingRequest?.title, "Save a file from fixture?");
  dialogs.getState().settleConfirmation(false);
  assert.equal(await shown, "declined");
  const allowed = ask({ title: "Show fixture's app full screen?", description: "d", confirmLabel: "Full screen" });
  dialogs.getState().settleConfirmation(true);
  assert.equal(await allowed, "allowed");

  // The handlers say so in the pane.
  const busy = harness({ confirm: async () => "busy" });
  assert.deepEqual((await busy.request("ui/request-display-mode", { mode: "fullscreen" }))?.result, { mode: "inline" });
  assert.match(busy.notices.at(-1)!, /another Orvlet prompt was open, so nothing was asked/);
  assert.doesNotMatch(busy.notices.join("\n"), /declined/);
  assert.deepEqual((await busy.request("ui/download-file", file))?.result, { isError: true });
  assert.match(busy.notices.at(-1)!, /"counter\.txt" from fixture was not saved: another Orvlet prompt was open, so nothing was asked/);
  assert.doesNotMatch(busy.notices.join("\n"), /you declined/);
  // A busy answer is not a decline: the next request is asked at once.
  const before = busy.asked.length;
  await busy.request("ui/request-display-mode", { mode: "fullscreen" });
  assert.equal(busy.asked.length, before + 1);
});

test("declines back off: no prompt during the cooldown, none at all after repeated declines until reopened", async () => {
  for (const [capability, method, params] of [
    ["display", "ui/request-display-mode", { mode: "fullscreen" }],
    ["file", "ui/download-file", file],
  ] as const) {
    const app = harness({ confirm: async () => "declined" });
    await app.request(method, params);
    assert.equal(app.asked.length, 1, capability);
    // Asking again at once does not reopen the window-global prompt.
    await app.request(method, params);
    assert.equal(app.asked.length, 1, `${capability}: not asked during the cooldown`);
    assert.match(app.notices.at(-1)!, /Orvlet waits 30 seconds after you decline before asking again/);
    app.clock.now += MCP_APP_PROMPT_COOLDOWN_MS;
    await app.request(method, params);
    assert.equal(app.asked.length, 2, `${capability}: asked after the cooldown`);
    for (let decline = 3; decline <= MCP_APP_PROMPT_MAX_DECLINES; decline += 1) {
      app.clock.now += MCP_APP_PROMPT_COOLDOWN_MS;
      await app.request(method, params);
    }
    assert.equal(app.asked.length, MCP_APP_PROMPT_MAX_DECLINES);
    app.clock.now += 10 * MCP_APP_PROMPT_COOLDOWN_MS;
    const blocked = await app.request(method, params);
    assert.equal(app.asked.length, MCP_APP_PROMPT_MAX_DECLINES, `${capability}: no more prompts in this mount`);
    assert.match(app.notices.at(-1)!, /Orvlet does not ask again until the app is reopened/);
    if (capability === "display") assert.deepEqual(blocked?.result, { mode: "inline" });
    else assert.deepEqual(blocked?.result, { isError: true });
  }
  // A cancelled native save dialog counts as a decline too (no stream of save dialogs).
  const cancelling = harness({ saveFileGuarded: async () => ({ success: false, canceled: true }) });
  await cancelling.request("ui/download-file", file);
  await cancelling.request("ui/download-file", file);
  assert.equal(cancelling.asked.length, 1);
});

test("full screen ends before Orvlet asks anything, so its prompts are never hidden behind the app", async () => {
  const app = harness();
  assert.deepEqual((await app.request("ui/request-display-mode", { mode: "fullscreen" }))?.result, { mode: "fullscreen" });
  assert.deepEqual(app.applied, ["fullscreen"]);
  await app.request("ui/download-file", file);
  assert.equal(app.asked.at(-1), "Save a file from fixture? [inline]", "inline before the save prompt");
  assert.deepEqual(
    app.inbox.filter((message) => message.method === "ui/notifications/host-context-changed").map((message) => message.params),
    [{ displayMode: "fullscreen" }, { displayMode: "inline" }],
    "the app is told",
  );
  assert.match(app.notices.join("\n"), /Full screen ended so that Orvlet's question is visible/);

  await app.request("ui/request-display-mode", { mode: "fullscreen" });
  assert.equal((await app.request("ui/open-link", { url: "https://example.com/" }))?.error?.code, MCP_APP_ERRORS.denied);
  assert.equal(app.asked.at(-1), "open https://example.com/ [inline]", "inline before the link prompt");
  assert.equal(app.host.currentDisplayMode, "inline");

  // Any other Orvlet prompt (the pane asks the bridge when one opens).
  await app.request("ui/request-display-mode", { mode: "fullscreen" });
  app.host.exitFullscreen("prompt");
  assert.equal(app.host.currentDisplayMode, "inline");
  assert.equal(app.applied.at(-1), "inline");
});

test("revocation by server, task and remote route drops mounts, staged context, Include and instance state", async () => {
  const store = new McpAppInstanceStore(() => "m");
  const target = harness({ store });
  const sibling = harness({ store, instance: identity({ toolCallId: "call-2" }) });
  const otherServer = harness({ store, instance: identity({ serverName: "other", toolCallId: "call-3" }) });
  const remote = harness({ store, instance: identity({ workspaceKey: "ssh://b/home/a/project", remoteSessionId: "remote-b" }) });
  for (const app of [target, sibling, otherServer, remote]) {
    await app.request("ui/update-model-context", text("shared"));
    await app.request("orvlet/instance-state/set", { state: { kept: true } });
  }
  const scope = scopeOf(identity());
  store.setIncluded(scope, store.contextsFor(scope)[0]!.instanceKey, true);

  assert.equal(store.revoke({ workspaceKey: WORKSPACE, serverName: "fixture" }, "fixture was disabled"), 2);
  assert.equal(store.revocationReason(target.mountId), "fixture was disabled");
  assert.equal(store.isCurrent(target.mountId), false);
  assert.deepEqual(store.contextsFor(scope).map((entry) => entry.serverName), ["other"]);
  assert.equal((await target.request("ui/update-model-context", text("late")))?.error?.code, MCP_APP_ERRORS.denied);
  assert.equal((await target.request("orvlet/instance-state/get"))?.error?.code, MCP_APP_ERRORS.denied);
  // Reopening after revocation restores nothing, and Include starts unset.
  const reopened = harness({ store });
  assert.deepEqual((await reopened.request("orvlet/instance-state/get"))?.result, { state: null });
  await reopened.request("ui/update-model-context", text("after revocation"));
  assert.equal(store.contextsFor(scope).find((entry) => entry.serverName === "fixture")?.included, false);
  // A same-path remote workspace with another identity is untouched.
  assert.equal(store.contextsFor(scopeOf(identity({ workspaceKey: "ssh://b/home/a/project", remoteSessionId: "remote-b" }))).length, 1);
  assert.deepEqual((await remote.request("orvlet/instance-state/get"))?.result, { state: { kept: true } });

  // By task: everything of that task in that workspace.
  assert.equal(store.revoke({ workspaceKey: WORKSPACE, taskId: "task-1" }, "The task was deleted"), 2);
  assert.deepEqual(store.contextsFor(scope), []);
  assert.equal(store.isCurrent(otherServer.mountId), false);
  assert.equal(store.isCurrent(remote.mountId), true);

  // Deleting a task through the renderer's task caches revokes it in the window store.
  const live = mcpAppInstanceStore.attach(identity({ workspaceKey: "remote-A", taskId: "deleted-task" }), "rev");
  removeTaskFromTaskCaches({ workspacePath: "/synthetic", workspaceIdentity: "remote-A", taskId: "deleted-task" });
  assert.equal(mcpAppInstanceStore.isCurrent(live), false);
  assert.match(mcpAppInstanceStore.revocationReason(live) ?? "", /task was deleted/);
});

function server(name: string, enabled: boolean, status: "connected" | "disconnected" | "error" | "connecting" | "unknown") {
  return {
    id: `orvletagentmcp:${name}`,
    name,
    config: { type: "stdio" as const, command: "node", args: [] },
    enabled,
    status,
    source: "orvletagentmcp" as const,
    scope: "user" as const,
  };
}

test("disabling, removing or disconnecting a server in this window's MCP configuration revokes its apps", () => {
  const store = new McpAppInstanceStore(() => "m");
  useMcpStore.setState({
    currentProjectPath: WORKSPACE,
    currentWorkspaceIdentity: undefined,
    isConfigLoaded: true,
    enabledStates: {},
    servers: [server("fixture", true, "connected"), server("second", true, "connected"), server("third", true, "connected")],
  });
  const stop = watchMcpAppServerRevocation(store, useMcpStore);
  try {
    const fixture = store.attach(identity(), "rev");
    const second = store.attach(identity({ serverName: "second", toolCallId: "c2" }), "rev");
    const third = store.attach(identity({ serverName: "third", toolCallId: "c3" }), "rev");
    const elsewhere = store.attach(identity({ workspaceKey: "/other", toolCallId: "c4" }), "rev");
    // A status refresh that keeps it connected changes nothing.
    useMcpStore.setState({ servers: [server("fixture", true, "connecting"), server("second", true, "connected"), server("third", true, "connected")] });
    useMcpStore.setState({ servers: [server("fixture", true, "connected"), server("second", true, "connected"), server("third", true, "connected")] });
    assert.equal(store.isCurrent(fixture), true);
    // Disabled.
    useMcpStore.setState({ enabledStates: { "orvletagentmcp:fixture": false } });
    assert.equal(store.isCurrent(fixture), false);
    assert.match(store.revocationReason(fixture) ?? "", /fixture was disabled, removed or disconnected/);
    assert.equal(store.isCurrent(elsewhere), true, "another workspace is untouched");
    // Disconnected.
    useMcpStore.setState({ servers: [server("fixture", true, "connected"), server("second", true, "error"), server("third", true, "connected")] });
    assert.equal(store.isCurrent(second), false);
    // Removed.
    useMcpStore.setState({ servers: [server("fixture", true, "connected"), server("second", true, "error")] });
    assert.equal(store.isCurrent(third), false);
    // Switching the window's project is not a revocation.
    const kept = store.attach(identity({ workspaceKey: "/other", serverName: "fixture", toolCallId: "c5" }), "rev");
    useMcpStore.setState({ currentProjectPath: "/other", servers: [] });
    assert.equal(store.isCurrent(kept), true);
  } finally {
    stop();
  }
});

test("console refusals: only error-level lines count, and flooding cannot hide the newest refusal", () => {
  const refusal = (origin: string) => `Refused to connect to '${origin}/x' because it violates the following Content Security Policy directive: "connect-src 'none'".`;
  let report = recordMcpAppSandboxRefusal(EMPTY_MCP_APP_BLOCKED_ORIGINS, { level: 1, message: refusal("https://forged-info.example") });
  assert.deepEqual(report, EMPTY_MCP_APP_BLOCKED_ORIGINS, "console.log lines are ignored");
  for (let index = 0; index < 20; index += 1) {
    report = recordMcpAppSandboxRefusal(report, { level: 3, message: refusal(`https://flood-${index}.example`) });
  }
  report = recordMcpAppSandboxRefusal(report, { level: "error", message: refusal("https://example.com") });
  assert.equal(report.recent.length, MCP_APP_MAX_BLOCKED_ORIGINS);
  assert.equal(report.recent.at(-1), "https://example.com", "the newest refusal is always listed");
  assert.equal(report.reports, 21);
  // A repeated origin moves to the end without growing the list.
  report = recordMcpAppSandboxRefusal(report, { level: 3, message: refusal("https://flood-19.example") });
  assert.equal(report.recent.at(-1), "https://flood-19.example");
  assert.equal(new Set(report.recent).size, report.recent.length);
});

test("app context shares the composer's selection budget (8 items, 16,000 characters together)", () => {
  const item = (length: number) => ({ text: "x".repeat(length) });
  assert.equal(mcpAppContextBudgetRefusal([item(100)], [item(9_000)]), null);
  assert.equal(mcpAppContextBudgetRefusal([], []), null);
  assert.match(mcpAppContextBudgetRefusal([item(8_000)], [item(9_000)]) ?? "", /16,000 characters/);
  assert.match(mcpAppContextBudgetRefusal([item(10_000)], [item(10_000)]) ?? "", /16,000 characters/);
  assert.match(
    mcpAppContextBudgetRefusal(Array.from({ length: 7 }, () => item(10)), [item(10), item(10)]) ?? "",
    /8 items/,
  );
  // Without included app context nothing is refused here (other context keeps its own limits).
  assert.equal(mcpAppContextBudgetRefusal([item(10_000), item(10_000)], []), null);
});
