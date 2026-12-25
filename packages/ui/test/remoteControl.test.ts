import { testDom } from "./domGlobals.js";
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/remoteControl.test.ts
// specs/remote-control.md: the task list and conversation projections a paired device sees, and the
// re-validation of every device action (one-time answers only, high-risk approvals need the Mac).
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { TabStoreProvider } from "../src/store/TabStoreProvider.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { RemoteControlSection } from "../src/settings/RemoteControlSection.js";
import { PeerPortForwardingSection } from "../src/settings/PeerPortForwardingSection.js";
import type { PeerEnvironmentView } from "@orvlet/shared/peer-environments";
import type { PeerPortForward } from "@orvlet/shared/preview-tunnel";
import type { IPlatformService, RemoteControlConfig, RemoteControlState } from "@orvlet/shared";
import {
  deriveRemoteDeviceName,
  normalizeRemoteDeviceName,
  remoteControlActionRequestSchema,
  remoteControlStartRequestSchema,
  remoteControlTaskListSchema,
  remoteStartTargetProblem,
  remoteTaskDetailSchema,
  REMOTE_CONTROL_MAX_ROWS,
  sameRemoteStartTarget,
  type RemoteControlActionRequest,
  type RemoteControlStart,
} from "@orvlet/shared";
import type { ConversationSnapshot, PendingInteraction } from "@orvlet/shared/orvlet-protocol-v4";
import enUS from "../src/i18n/locales/en-US.js";
import type { AgentManagerGroup, AgentManagerProjectInput } from "../src/agent-manager/agentManagerModel.js";
import {
  buildRemoteStartTargets,
  decideRemoteStart,
  projectMatchesStartTarget,
  remoteStartFirstInput,
  remoteStartTargetOf,
} from "../src/remote-control/remoteControlStart.js";
import {
  buildRemoteTaskList,
  decideRemoteAction,
  projectRemoteTaskDetail,
  remoteCanReply,
} from "../src/remote-control/remoteControlProjection.js";
import { encodeQrCode } from "../src/lib/qrCode.js";
import { SECRET_READ_PERMISSION_REASON } from "../src/lib/permissionPresentation.js";

const format = (descriptor: { id: string }, values?: Record<string, string | number>) => {
  let text = enUS[descriptor.id] ?? descriptor.id;
  for (const [key, value] of Object.entries(values ?? {})) text = text.replaceAll(`{${key}}`, String(value));
  return text;
};

type OptionKind = "allowOnce" | "allowAlways" | "deny" | "custom";

function permission(
  interactionId: string,
  overrides: { toolName?: string; options?: Array<{ optionId: string; kind: OptionKind }>; detail?: unknown; summary?: string } = {},
): PendingInteraction {
  return {
    interactionId,
    kind: "permission",
    anchorRowId: null,
    createdAt: 1,
    payload: {
      kind: "permission",
      toolCallId: `call-${interactionId}`,
      toolName: overrides.toolName ?? "Bash",
      summary: overrides.summary ?? "Tool has side effects and requires approval",
      detail: overrides.detail ?? { command: "npm test" },
      options: (
        overrides.options ?? [
          { optionId: "allow", kind: "allowOnce" },
          { optionId: "always", kind: "allowAlways" },
          { optionId: "deny", kind: "deny" },
        ]
      ).map((option) => ({ ...option, label: option.optionId })),
      fullAccessOption: { optionId: "fullAccess", kind: "custom", label: "Full access" },
    },
  } as PendingInteraction;
}

function question(interactionId: string, payload: Record<string, unknown> = {}): PendingInteraction {
  return {
    interactionId,
    kind: "userInput",
    anchorRowId: null,
    createdAt: 1,
    payload: { kind: "userInput", prompt: "Which branch?", freeText: true, ...payload },
  } as PendingInteraction;
}

function snapshot(
  overrides: {
    pending?: PendingInteraction[];
    phase?: string;
    canStop?: boolean;
    rows?: unknown[];
    firstRowId?: number | null;
  } = {},
): ConversationSnapshot {
  const rows = overrides.rows ?? [];
  return {
    sessionId: "task-1",
    pendingInteractions: overrides.pending ?? [],
    meta: { title: "Fix the build" },
    control: {
      phase: overrides.phase ?? "completedSuccess",
      canStop: overrides.canStop ?? false,
      activeWorks: overrides.canStop ? [{ kind: "primaryTurn", foregroundExecutionId: "exec-1", startedAt: 1 }] : [],
    },
    rows: { window: rows, totalCount: rows.length, firstRowId: overrides.firstRowId ?? ((rows[0] as { rowId?: number })?.rowId ?? null) },
  } as unknown as ConversationSnapshot;
}

const request = (value: RemoteControlActionRequest) => remoteControlActionRequestSchema.parse(value);

test("task list: the Agent Manager entries with bounded text and no paths", () => {
  const groups = [
    {
      key: "p1",
      label: "orvlet",
      isRemote: false,
      isNoProject: false,
      entries: [
        {
          key: "k1",
          projectKey: "p1",
          taskId: "task-1",
          workspacePath: "/Users/someone/secret/orvlet",
          title: "Fix\nthe build ".repeat(40),
          status: "approval",
          since: 1000.4,
          lastActivityAt: 1,
          currentTool: "mcp__node_repl__js",
          modelLabel: "Local/qwen3",
          subagents: [],
          subagentsRunning: 0,
          subagentsEnded: 0,
          workflowRuns: [],
        },
      ],
    },
    { key: "p2", label: "server", isRemote: true, isNoProject: false, entries: [{ key: "k2", projectKey: "p2", taskId: "task-2", workspacePath: "/srv", title: "", status: "done", since: 5, lastActivityAt: 5, subagents: [], subagentsRunning: 0, subagentsEnded: 0, workflowRuns: [] }] },
  ] as unknown as AgentManagerGroup[];
  const tasks = buildRemoteTaskList(groups, "Untitled task");
  assert.equal(tasks.length, 2);
  assert.equal(tasks[0]!.title.length <= 200, true);
  assert.equal(tasks[0]!.title.includes("\n"), false);
  assert.equal(tasks[0]!.since, 1000);
  assert.equal(tasks[1]!.title, "Untitled task");
  assert.equal(tasks[1]!.remote, true);
  assert.equal(JSON.stringify(tasks).includes("/Users/someone"), false, "no workspace paths");
});

test("conversation projection: user, assistant and tool lines only, bounded, no tool output", () => {
  const rows: unknown[] = [
    { kind: "userInput", rowId: 1, turnId: "t", createdAt: 1, createdAtSeq: 1, text: "Run the tests", origin: "realUser" },
    { kind: "userInput", rowId: 2, turnId: "t", createdAt: 1, createdAtSeq: 2, text: "background result", origin: "backgroundResult" },
    { kind: "reasoning", rowId: 3, turnId: "t", createdAt: 1, createdAtSeq: 3, text: "private thoughts", state: "complete" },
    { kind: "toolCall", rowId: 4, turnId: "t", createdAt: 2, createdAtSeq: 4, toolCallId: "c", toolName: "Bash", status: "success", inputText: "", input: { command: "npm test" }, output: { type: "text", text: "SECRET OUTPUT" } },
    { kind: "assistantText", rowId: 5, turnId: "t", createdAt: 3, createdAtSeq: 5, text: "All green.", state: "streaming" },
  ];
  const detail = projectRemoteTaskDetail(snapshot({ rows, firstRowId: 1 }), "fallback", format);
  assert.deepEqual(
    detail.items.map((item) => item.kind),
    ["user", "tool", "assistant"],
  );
  assert.deepEqual(detail.items[1], { kind: "tool", id: 4, tool: "Bash", subject: "npm test", status: "done", at: 2 });
  assert.equal(JSON.stringify(detail).includes("SECRET OUTPUT"), false);
  assert.equal(JSON.stringify(detail).includes("private thoughts"), false);
  assert.equal(detail.olderItemsOmitted, false);
  assert.equal(detail.canReply, true);
  assert.equal(remoteTaskDetailSchema.safeParse(detail).success, true);

  const many = Array.from({ length: 200 }, (_, index) => ({ kind: "assistantText", rowId: index + 10, turnId: "t", createdAt: 1, createdAtSeq: index, text: "x".repeat(9_000), state: "complete" }));
  const bounded = projectRemoteTaskDetail(snapshot({ rows: many, firstRowId: 1 }), "fallback", format);
  assert.equal(bounded.items.length, REMOTE_CONTROL_MAX_ROWS);
  assert.equal(bounded.olderItemsOmitted, true);
  assert.equal(remoteTaskDetailSchema.safeParse(bounded).success, true, "texts are clipped to the schema's bounds");
});

test("pending approval: plain English, one-time options only, high risk needs the Mac", () => {
  const plain = projectRemoteTaskDetail(snapshot({ pending: [permission("p1")], phase: "running", canStop: true }), "t", format);
  assert.equal(plain.status, "approval");
  assert.equal(plain.canReply, false);
  assert.deepEqual(plain.pending, {
    kind: "approval",
    interactionId: "p1",
    title: format({ id: "permission.title.shell" }),
    subject: "npm test",
    canApprove: true,
    needsMac: false,
    canDeny: true,
  });
  for (const risky of [
    permission("p2", { summary: "High risk tools require explicit approval" }),
    permission("p3", { detail: { command: "rm -rf build", dangerouslyDisableSandbox: true } }),
    permission("p4", { toolName: "Read", detail: { file_path: "/tmp/project/.env" }, summary: SECRET_READ_PERMISSION_REASON }),
    permission("p6", { toolName: "computer_use_click", detail: { app: "TextEdit", x: 1, y: 2 } }),
    permission("p5", { options: [{ optionId: "always", kind: "allowAlways" }, { optionId: "deny", kind: "deny" }] }),
  ]) {
    const detail = projectRemoteTaskDetail(snapshot({ pending: [risky] }), "t", format);
    assert.equal(detail.pending?.kind, "approval");
    if (detail.pending?.kind !== "approval") continue;
    assert.equal(detail.pending.canApprove, false, risky.interactionId);
    assert.equal(detail.pending.needsMac, true, risky.interactionId);
    const decision = decideRemoteAction(request({ action: "approve", interactionId: risky.interactionId }), snapshot({ pending: [risky] }));
    assert.equal(decision.kind, "refused", risky.interactionId);
    assert.deepEqual(decideRemoteAction(request({ action: "deny", interactionId: risky.interactionId }), snapshot({ pending: [risky] })), {
      kind: "resolveInteraction",
      interactionId: risky.interactionId,
      answer: { optionId: "deny" },
    });
  }
});

test("actions: never Full access or always, stale requests, stop and reply rules", () => {
  const current = snapshot({ pending: [permission("p1")], phase: "running", canStop: true });
  assert.deepEqual(decideRemoteAction(request({ action: "approve", interactionId: "p1" }), current), {
    kind: "resolveInteraction",
    interactionId: "p1",
    answer: { optionId: "allow" },
  });
  assert.equal(decideRemoteAction(request({ action: "approve", interactionId: "gone" }), current).kind, "stale");
  assert.equal(decideRemoteAction(request({ action: "answer", interactionId: "p1", text: "yes" }), current).kind, "refused");
  assert.deepEqual(decideRemoteAction(request({ action: "stop" }), current), { kind: "stop", expectedForegroundExecutionId: "exec-1" });
  assert.equal(decideRemoteAction(request({ action: "reply", text: "more" }), current).kind, "refused", "no reply while it runs");
  assert.equal(decideRemoteAction(request({ action: "stop" }), snapshot()).kind, "stale");
  assert.deepEqual(decideRemoteAction(request({ action: "reply", text: "  Now add tests " }), snapshot()), { kind: "sendText", text: "Now add tests" });
  assert.equal(remoteCanReply(snapshot({ phase: "completedInterrupted" })), true);
  assert.equal(remoteCanReply(snapshot({ phase: "running", canStop: true })), false);

  // Questions: only a plain free-text answer.
  const simple = snapshot({ pending: [question("q1")] });
  assert.deepEqual(decideRemoteAction(request({ action: "answer", interactionId: "q1", text: "main" }), simple), {
    kind: "resolveInteraction",
    interactionId: "q1",
    answer: { freeText: "main" },
  });
  for (const payload of [{ sensitive: true }, { toolName: "ExitPlanMode" }, { questions: [{ question: "Pick", header: "Pick", options: [] }] }]) {
    const hard = snapshot({ pending: [question("q2", payload)] });
    assert.equal(decideRemoteAction(request({ action: "answer", interactionId: "q2", text: "x" }), hard).kind, "refused");
    const projected = projectRemoteTaskDetail(hard, "t", format).pending;
    assert.equal(projected?.kind === "question" && projected.canAnswer, false);
  }
  assert.equal(decideRemoteAction(request({ action: "approve", interactionId: "q1" }), simple).kind, "refused");

  // The request schema admits only the v1 actions, each with exactly its fields.
  assert.equal(remoteControlActionRequestSchema.safeParse({ action: "fullAccess" }).success, false);
  assert.equal(remoteControlActionRequestSchema.safeParse({ action: "approve" }).success, false);
  assert.equal(remoteControlActionRequestSchema.safeParse({ action: "stop", interactionId: "p1" }).success, false);
  assert.equal(remoteControlActionRequestSchema.safeParse({ action: "reply", text: "   " }).success, false);
  assert.equal(remoteControlActionRequestSchema.safeParse({ action: "approve", interactionId: "p1", optionId: "fullAccess" }).success, false);
});

test("device names come from the user agent and are one short printable line", () => {
  assert.equal(deriveRemoteDeviceName("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)"), "iPhone");
  assert.equal(deriveRemoteDeviceName("Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X)"), "iPad");
  assert.equal(deriveRemoteDeviceName("Mozilla/5.0 (Linux; Android 14; Pixel 8) Mobile Safari"), "Android phone");
  assert.equal(deriveRemoteDeviceName("Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)"), "Mac browser");
  assert.equal(deriveRemoteDeviceName(undefined), "Browser");
  assert.equal(normalizeRemoteDeviceName("  My\n\tphone\u0007  ", "iPhone"), "My phone");
  assert.equal(normalizeRemoteDeviceName("   ", "iPhone"), "iPhone");
  assert.equal(normalizeRemoteDeviceName("x".repeat(100), "iPhone").length, 40);
});

test("QR code: a square matrix with finder patterns, sized for the pairing address", () => {
  const modules = encodeQrCode(`https://192.168.100.200:47831/#fp=${"AB:".repeat(31)}AB`);
  assert.equal(modules.length, modules[0]!.length);
  assert.equal((modules.length - 17) % 4, 0);
  // Top-left finder: dark ring, light ring, dark center.
  assert.equal(modules[0]![0], true);
  assert.equal(modules[1]![1], false);
  assert.equal(modules[3]![3], true);
  assert.throws(() => encodeQrCode("x".repeat(1_000)), /too long/u);
});

// ── Starting tasks from a paired device (specs/remote-control.md) ──

const localProject: AgentManagerProjectInput = { workspacePath: "/Users/me/app", label: "app", isNoProject: false };
const remoteProject: AgentManagerProjectInput = {
  workspacePath: "/Users/me/app",
  workspaceIdentity: "remote:ssh:box:22:me:/Users/me/app",
  endpointKey: "remote-session-1",
  label: "app",
  hostLabel: "box",
  isNoProject: false,
};
const remoteWithoutIdentity: AgentManagerProjectInput = {
  workspacePath: "/srv/other",
  endpointKey: "remote-session-2",
  label: "other",
  isNoProject: false,
};
const noProject: AgentManagerProjectInput = { workspacePath: "/Users/me/.orvlet/chats", label: "No project", isNoProject: true };
const qwen = { provider: "local-llm", providerName: "Local", model: "qwen" };

function startOf(target: { workspace: string; remote: boolean }, extra: Partial<RemoteControlStart> = {}): RemoteControlStart {
  return {
    startId: "s-1",
    ...target,
    prompt: "Fix the build",
    device: { id: "d-1", name: "iPhone" },
    ...extra,
  };
}

test("start targets: workspace key and remote flag, remote only by identity, never the no-project folder", () => {
  assert.deepEqual(remoteStartTargetOf(localProject), { workspace: "/Users/me/app", remote: false });
  assert.deepEqual(remoteStartTargetOf(remoteProject), { workspace: "remote:ssh:box:22:me:/Users/me/app", remote: true });
  const projects = [localProject, remoteProject, remoteWithoutIdentity, noProject];
  // Allowing the local path does not report the remote project with the same path, and vice versa.
  assert.deepEqual(buildRemoteStartTargets(projects, [{ workspace: "/Users/me/app", remote: false }]), [
    { workspace: "/Users/me/app", remote: false },
  ]);
  assert.deepEqual(buildRemoteStartTargets([remoteProject], [{ workspace: "/Users/me/app", remote: false }]), []);
  assert.deepEqual(buildRemoteStartTargets([remoteProject], [{ workspace: "/Users/me/app", remote: true }]), [], "a path is not an identity");
  assert.deepEqual(buildRemoteStartTargets([remoteWithoutIdentity], [{ workspace: "/srv/other", remote: true }]), []);
  assert.deepEqual(buildRemoteStartTargets([noProject], [{ workspace: "/Users/me/.orvlet/chats", remote: false }]), []);
  assert.deepEqual(buildRemoteStartTargets(projects, []), [], "nothing is allowed by default");
  assert.equal(projectMatchesStartTarget(remoteProject, { workspace: "remote:ssh:box:22:me:/Users/me/app", remote: true }), true);
  assert.match(remoteStartTargetProblem({ workspace: "/srv/other", remote: true }) ?? "", /workspace identity/u);
  assert.equal(sameRemoteStartTarget({ workspace: "/a", remote: false }, { workspace: "/a", remote: true }), false);
});

test("decideRemoteStart: allowlist and open project re-checked, always Ask before changes", () => {
  const context = {
    allowed: [
      { workspace: "/Users/me/app", remote: false },
      { workspace: "remote:ssh:box:22:me:/Users/me/app", remote: true },
    ],
    projects: [localProject, remoteProject],
    models: [qwen],
  };
  const local = decideRemoteStart(startOf({ workspace: "/Users/me/app", remote: false }), context);
  assert.equal(local.kind, "start");
  assert.deepEqual(local.kind === "start" ? local.firstInput : null, { text: "Fix the build", mode: "build", planEnabled: false });
  assert.equal(local.kind === "start" ? local.project : null, localProject);

  const remote = decideRemoteStart(
    startOf({ workspace: "remote:ssh:box:22:me:/Users/me/app", remote: true }, { model: { provider: "local-llm", model: "qwen" } }),
    context,
  );
  assert.equal(remote.kind === "start" ? remote.project : null, remoteProject, "routed to the remote project by identity");
  assert.deepEqual(remote.kind === "start" ? remote.firstInput : null, {
    text: "Fix the build",
    mode: "build",
    planEnabled: false,
    modelSelection: { providerId: "local-llm", modelId: "qwen" },
  });

  // Not allowed in this window's allowlist (e.g. removed in Settings after Main checked it).
  assert.deepEqual(decideRemoteStart(startOf({ workspace: "/Users/me/app", remote: false }), { ...context, allowed: [] }), {
    kind: "refused",
    message: "This project does not allow new tasks from paired devices.",
  });
  // Allowed but the local project is not open here; a remote project with the same path does not stand in.
  assert.deepEqual(
    decideRemoteStart(startOf({ workspace: "/Users/me/app", remote: false }), { ...context, projects: [remoteProject] }),
    { kind: "refused", message: "Open this project on your Mac first." },
  );
  // A model that is no longer selectable.
  assert.deepEqual(
    decideRemoteStart(startOf({ workspace: "/Users/me/app", remote: false }, { model: { provider: "cloud", model: "big" } }), context),
    { kind: "refused", message: "That model is not available on your Mac." },
  );
  // A model that requires a reasoning level gets the level the window resolved for it.
  const withLevel = decideRemoteStart(
    startOf({ workspace: "/Users/me/app", remote: false }, { model: { provider: "local-llm", model: "qwen" } }),
    { ...context, models: [{ ...qwen, reasoningLevel: "default" }] },
  );
  assert.deepEqual(withLevel.kind === "start" ? withLevel.firstInput.modelSelection : null, {
    providerId: "local-llm",
    modelId: "qwen",
    options: { reasoningLevel: "default" },
  });
  // Whatever a caller passes, the first input is Ask before changes with plan off.
  const input = remoteStartFirstInput("x");
  assert.equal(input.mode, "build");
  assert.equal(input.planEnabled, false);
});

test("start schemas: no mode, bounded prompt, strict fields", () => {
  assert.equal(remoteControlStartRequestSchema.safeParse({ projectId: "p", prompt: "go" }).success, true);
  assert.equal(remoteControlStartRequestSchema.safeParse({ projectId: "p", prompt: "go", mode: "ask" }).success, false);
  assert.equal(remoteControlStartRequestSchema.safeParse({ projectId: "p", prompt: "  " }).success, false);
  assert.equal(remoteControlStartRequestSchema.safeParse({ projectId: "p", prompt: "x".repeat(4_001) }).success, false);
  assert.equal(
    remoteControlStartRequestSchema.safeParse({ projectId: "p", prompt: "go", model: { provider: "a", model: "b", reasoning: "max" } }).success,
    false,
  );
  // A window's report without the new fields still parses (empty lists).
  assert.deepEqual(remoteControlTaskListSchema.parse({ tasks: [] }), { tasks: [], startTargets: [], models: [], openWorkspaces: [], limits: [] });
});


function uncheckedRemoteState(available: boolean | null = null) {
  return {
    available,
    protectedDataLoaded: false,
    config: { enabled: false, address: "127.0.0.1", port: 47831 },
    running: false,
    error: available === false ? "OS credential storage is unavailable, so remote control cannot be turned on." : null,
    url: null,
    fingerprint: null,
    interfaces: [{ kind: "loopback", address: "127.0.0.1", interfaceName: "lo0" }],
    pairing: null,
    pairingEndedReason: null,
    devices: [],
    activity: [],
    startProjects: [],
  } as unknown as RemoteControlState;
}

// useProjectDisplayNames reads app settings through useSettings.
const remoteSettingsServices = {
  settingService: { get: async () => ({}), update: async () => ({}) },
  broadcastService: { send: async () => undefined, subscribe: () => () => undefined },
  orvletAgentService: { syncAppRuntimePreferences: async () => undefined },
};

async function mountRemoteSettings(state: RemoteControlState, configure: (config: RemoteControlConfig) => Promise<RemoteControlState>) {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const calls = { reads: 0, changes: [] as RemoteControlConfig[] };
  const platform = {
    getRemoteControlState: async () => { calls.reads++; return state; },
    configureRemoteControl: async (config: RemoteControlConfig) => { calls.changes.push(config); return configure(config); },
    onRemoteControlStateChanged: () => () => {},
  } as unknown as IPlatformService;
  await act(async () => {
    root.render(React.createElement(PlatformProvider, { platform, children:
      React.createElement(ServiceProvider, { services: remoteSettingsServices as never, children:
        React.createElement(TabStoreProvider, { children:
          React.createElement(OrvletIntlProvider, { children: React.createElement(RemoteControlSection) }) }) }) }));
  });
  return { container, calls, close: () => act(async () => root.unmount()) };
}

test("credential admission settings: unchecked availability allows one deliberate enable request", async () => {
  const initial = uncheckedRemoteState();
  let resolveEnable!: (state: RemoteControlState) => void;
  const pending = new Promise<RemoteControlState>((resolve) => { resolveEnable = resolve; });
  const mounted = await mountRemoteSettings(initial, async () => pending);
  try {
    assert.equal(mounted.calls.reads, 1);
    assert.deepEqual(mounted.calls.changes, [], "mounting Settings sends no credential/configuration request");
    const control = mounted.container.querySelector<HTMLButtonElement>('[data-testid="settings-remote-control-enabled"]');
    assert.ok(control);
    assert.equal(control.disabled, false, "unchecked is not falsely unavailable");
    assert.match(mounted.container.textContent ?? "", /macOS may ask for Keychain permission/u);
    await act(async () => { control.click(); });
    assert.deepEqual(mounted.calls.changes, [{ enabled: true, address: "127.0.0.1", port: 47831 }]);
    assert.equal(control.disabled, true, "pending admission cannot be submitted twice");
    await act(async () => { resolveEnable(uncheckedRemoteState(false)); });
    assert.equal(control.getAttribute("aria-checked"), "false", "native denial never claims the feature is enabled");
    assert.equal(control.disabled, false, "a later deliberate retry remains possible");
    assert.match(mounted.container.textContent ?? "", /OS credential storage is unavailable/u);
  } finally {
    resolveEnable(uncheckedRemoteState(false));
    await mounted.close();
  }
});

test("credential admission settings: unopened protected data is not shown as empty or editable", async () => {
  const mounted = await mountRemoteSettings(uncheckedRemoteState(), async () => uncheckedRemoteState());
  try {
    assert.ok(mounted.container.querySelector('[data-testid="settings-remote-control-protected-unloaded"]'));
    assert.doesNotMatch(mounted.container.textContent ?? "", /No paired devices\.|Nothing yet\./u);
    assert.equal(mounted.container.querySelector('[data-testid="settings-remote-control-start-projects"]'), null);
    assert.deepEqual(mounted.calls.changes, []);
  } finally { await mounted.close(); }
});

test("credential admission settings: loaded protected history remains visible after disabling", async () => {
  const state = {
    ...uncheckedRemoteState(true),
    protectedDataLoaded: true,
    devices: [{ id: "fixture-device", name: "Fixture phone", pairedAt: 1, lastSeenAt: 2 }],
    activity: [{ at: 3, device: "Fixture phone", action: "reply", outcome: "done" }],
  } as RemoteControlState;
  const mounted = await mountRemoteSettings(state, async () => state);
  try {
    assert.match(mounted.container.textContent ?? "", /Fixture phone/u);
    assert.ok(mounted.container.querySelector('[data-testid="settings-remote-control-revoke-fixture-device"]'));
    assert.equal(mounted.container.querySelector('[data-testid="settings-remote-control-protected-unloaded"]'), null);
    assert.deepEqual(mounted.calls.changes, []);
  } finally { await mounted.close(); }
});

test("row 3159: the detail carries a bounded read-only plan, subagent names and a queue count, never queued text", () => {
  const base = snapshot();
  const withExtras = {
    ...base,
    plan: {
      updatedAt: 1,
      items: [
        { id: "a", content: "Write the summary\nin two lines", status: "inProgress" },
        { id: "b", content: "x".repeat(900), status: "pending" },
        ...Array.from({ length: 40 }, (_, index) => ({ id: `c${index}`, content: `Step ${index}`, status: "completed" })),
      ],
    },
    subagents: {
      revision: 1,
      childSessionIds: [],
      endedTotal: 0,
      running: [
        { childSessionId: "s1", subagentType: "explore", title: "Search the repo", status: "running" },
        { childSessionId: "s2", subagentType: "review", title: "", status: "waiting", summary: "secret tool output" },
      ],
    },
    queue: { autoDrain: true, items: [{ intentId: "q1", text: "a queued message that stays on the Mac" }, { intentId: "q2", text: "another" }] },
  } as unknown as ConversationSnapshot;
  const detail = projectRemoteTaskDetail(withExtras, "t", format);
  assert.equal(remoteTaskDetailSchema.safeParse(detail).success, true);
  assert.equal(detail.plan?.length, 30, "at most 30 plan items");
  assert.equal(detail.plan?.[0]?.text, "Write the summary in two lines");
  assert.equal(detail.plan?.[1]?.text.length, 300, "each item clipped to 300 characters");
  assert.deepEqual(detail.subagents, [
    { name: "Search the repo", status: "running" },
    { name: "review", status: "waiting" },
  ]);
  assert.equal(detail.queuedMessages, 2);
  const serialized = JSON.stringify(detail);
  assert.doesNotMatch(serialized, /stays on the Mac|secret tool output/u);
  const bare = projectRemoteTaskDetail(base, "t", format);
  assert.equal("plan" in bare || "subagents" in bare || "queuedMessages" in bare, false, "nothing is added when there is nothing to show");
});

test("row 3159: actual proposal input is bounded and never inferred from outputs or reasoning", () => {
  const row = (rowId: number, input: unknown, extra = {}) => ({
    kind: "toolCall", rowId, turnId: "t", createdAt: 1, createdAtSeq: rowId,
    toolCallId: `plan-${rowId}`, toolName: "ExitPlanMode", status: "success", inputText: "", input, ...extra,
  });
  const proposal = "<img src=x onerror=alert(1)>\n# Actual proposal\n" + "x".repeat(20_000);
  const project = (rows: unknown[], pending: PendingInteraction[] = []) =>
    projectRemoteTaskDetail(snapshot({ rows, pending }), "t", format);
  const detail = project([row(1, { plan: proposal, planFilePath: "/private/plan.md" }, {
    output: { type: "text", text: "SECRET OUTPUT" },
  })]);
  assert.equal(detail.proposedPlan, proposal.slice(0, 11_999) + "…");
  assert.equal(remoteTaskDetailSchema.safeParse(detail).success, true);
  assert.equal(remoteTaskDetailSchema.safeParse({ ...detail, proposedPlan: "x".repeat(12_001) }).success, false);
  assert.doesNotMatch(JSON.stringify(detail), /SECRET OUTPUT|private\/plan/u);
  assert.equal(project([row(1, { plan: "older" }), row(2, { plan: "newer" })]).proposedPlan, "newer");
  assert.equal(project([row(1, undefined, { inputText: '{"plan":"JSON proposal"}' })]).proposedPlan, "JSON proposal");
  for (const input of [undefined, null, { plan: 42 }, { plan: "   " }]) {
    assert.equal(project([row(1, input, { output: { plan: "must not escape" } })]).proposedPlan, undefined);
  }
  assert.equal(project([row(1, { plan: "older" }), row(2, undefined, { inputText: '{"plan":' })]).proposedPlan, undefined);
  const pending = question("plan-pending", { toolName: "ExitPlanMode", input: { plan: "Current proposal" }, freeText: false });
  assert.equal(project([row(1, { plan: "older" })], [pending]).proposedPlan, "Current proposal");
  assert.equal(project([], [question("unrelated", { input: { plan: "not a plan proposal" } })]).proposedPlan, undefined);
});

test("row 3161: a start's staged files become the first message's attachments, nothing else changes", () => {
  const context = {
    allowed: [{ workspace: "/Users/me/app", remote: false }],
    projects: [localProject],
    models: [qwen],
  };
  const files = [{ uploadId: "u1", path: "/staged/photo.jpg", fileName: "photo.jpg", mime: "image/jpeg", bytes: 12 }];
  const decision = decideRemoteStart({ ...startOf({ workspace: "/Users/me/app", remote: false }), files }, context);
  assert.equal(decision.kind, "start");
  if (decision.kind !== "start") return;
  assert.deepEqual(decision.firstInput.attachments, [{ ref: "/staged/photo.jpg", fileName: "photo.jpg", mime: "image/jpeg", bytes: 12 }]);
  assert.equal(decision.firstInput.mode, "build");
  assert.equal(decision.firstInput.planEnabled, false);
  const none = decideRemoteStart(startOf({ workspace: "/Users/me/app", remote: false }), context);
  assert.equal(none.kind === "start" && "attachments" in none.firstInput, false);
  assert.equal(remoteControlStartRequestSchema.safeParse({ projectId: "p", prompt: "go", uploads: Array.from({ length: 11 }, (_, i) => ({ uploadId: `u${i}` })) }).success, false, "at most ten files");
});

test("WS-1F UI: Preview loopback tunnel toggle honors administrator block and PeerPortForwardingSection enforces terminal:operate", async () => {
  const blockedState = {
    ...uncheckedRemoteState(true),
    previewTunnel: { enabled: false, blockedByAdministrator: true, activeConnections: 0 },
  } as RemoteControlState;
  const mounted = await mountRemoteSettings(blockedState, async () => blockedState);
  try {
    const toggle = mounted.container.querySelector<HTMLButtonElement>('[data-testid="settings-remote-control-preview-tunnel"]');
    assert.ok(toggle, "preview loopback tunnel toggle renders in RemoteControlSection");
    assert.equal(toggle.disabled, true, "toggle is disabled when blocked by administrator");
    assert.equal(toggle.getAttribute("aria-checked"), "false");
    assert.match(mounted.container.textContent ?? "", /Not allowed by your administrator\. Active preview tunnel connections are closed immediately\./u);
  } finally {
    await mounted.close();
  }

  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const openedCalls: Array<{ environmentId: string; remotePort: number }> = [];
  const closedCalls: Array<{ environmentId: string; remotePort: number }> = [];
  const platform = {
    openPeerPortForward: async (input: { environmentId: string; remotePort: number }) => {
      openedCalls.push(input);
      return {
        environmentId: input.environmentId,
        environmentName: "Build Mac",
        remotePort: input.remotePort,
        localPort: 54321,
        localUrl: "http://127.0.0.1:54321",
        createdAt: 1,
      };
    },
    closePeerPortForward: async (input: { environmentId: string; remotePort: number }) => {
      closedCalls.push(input);
    },
  } as unknown as IPlatformService;

  const limitedEnv: PeerEnvironmentView = {
    id: "env-limited",
    name: "Limited Mac",
    fingerprint: "aa".repeat(32),
    pairedAt: 1,
    connected: true,
    hostName: "Limited Mac",
    error: null,
    placement: "normal",
    sourceControl: "off",
    routes: [
      {
        id: "r1",
        kind: "lan",
        host: "192.168.1.20",
        port: 47831,
        source: "manual",
        inUse: true,
        grant: { scopes: ["tasks:read"], includesAccessManagement: false },
      },
    ],
  };

  const fullEnv: PeerEnvironmentView = {
    ...limitedEnv,
    id: "env-full",
    name: "Build Mac",
    routes: [
      {
        ...limitedEnv.routes[0]!,
        grant: { scopes: ["tasks:read", "terminal:operate"], includesAccessManagement: false },
      },
    ],
  };

  const activeForwards: PeerPortForward[] = [
    {
      environmentId: "env-full",
      environmentName: "Build Mac",
      remotePort: 3000,
      localPort: 3000,
      localUrl: "http://127.0.0.1:3000",
      createdAt: 1,
    },
  ];

  try {
    await act(async () => {
      root.render(
        React.createElement(PlatformProvider, {
          platform,
          children: React.createElement(PeerPortForwardingSection, {
            environment: limitedEnv,
            forwards: [],
            busy: false,
          }),
        }),
      );
    });
    const limitedInput = container.querySelector<HTMLInputElement>('[data-testid="peer-forward-port-input-env-limited"]');
    assert.ok(limitedInput);
    assert.equal(limitedInput.disabled, true, "port forwarding input is disabled without terminal:operate");
    assert.match(container.textContent ?? "", /Requires terminal:operate permission/u);

    await act(async () => {
      root.render(
        React.createElement(PlatformProvider, {
          platform,
          children: React.createElement(PeerPortForwardingSection, {
            environment: fullEnv,
            forwards: activeForwards,
            busy: false,
          }),
        }),
      );
    });
    const fullInput = container.querySelector<HTMLInputElement>('[data-testid="peer-forward-port-input-env-full"]');
    assert.ok(fullInput);
    assert.equal(fullInput.disabled, false);
    assert.ok(container.querySelector('[data-testid="peer-forward-item-env-full-3000"]'));
    const stopButton = container.querySelector<HTMLButtonElement>('[data-testid="peer-forward-stop-env-full-3000"]');
    assert.ok(stopButton);
    await act(async () => {
      stopButton.click();
    });
    assert.deepEqual(closedCalls, [{ environmentId: "env-full", remotePort: 3000 }]);
    assert.deepEqual(openedCalls, []);
  } finally {
    await act(async () => {
      root.unmount();
    });
  }
});
