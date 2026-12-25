import assert from "node:assert/strict";
import test from "node:test";
import type { IChannelServer, IServerChannel } from "../packages/rpc/src/index.ts";
import { ServiceChannels } from "../packages/shared/src/channels.ts";
import { hostAttachServicePortMessageSchema } from "../packages/shared/src/validation.ts";
import { createWindowHostAttachmentRegistry } from "../packages/desktop/src/host/windowHostAttachmentRegistry.ts";
import {
  createTaskWindowReadOnlyLeaseChannelServer,
  TASK_WINDOW_READ_ONLY_LEASE_ERROR,
} from "../packages/desktop/src/host/taskWindowReadOnlyLease.ts";

function createServerHarness(lease: { workspacePath?: string } = {}) {
  const channels = new Map<string, IServerChannel<string>>();
  const calls: Array<{ channel: string; method: string }> = [];
  const base: IChannelServer<string> = {
    registerChannel(name, channel) {
      channels.set(name, channel);
    },
  };
  const server = createTaskWindowReadOnlyLeaseChannelServer(base, lease);
  const register = (name: string) => {
    server.registerChannel(name, {
      call(_ctx, method) {
        calls.push({ channel: name, method });
        return Promise.resolve({ ok: true });
      },
      listen() {
        return () => undefined;
      },
    });
  };
  return { channels, calls, register };
}

test("a read-only task-window lease admits task and conversation reads but rejects writes before dispatch", async () => {
  const { channels, calls, register } = createServerHarness();
  register(ServiceChannels.OrvletTask);
  register(ServiceChannels.OrvletAgent);

  assert.deepEqual(
    await channels.get(ServiceChannels.OrvletTask)!.call("host", "getTaskSnapshot", {}),
    { ok: true },
  );
  assert.deepEqual(
    await channels.get(ServiceChannels.OrvletAgent)!.call("host", "conversationRowsRangeV4", {}),
    { ok: true },
  );

  for (const [channelName, method] of [
    [ServiceChannels.OrvletTask, "sendPrompt"],
    [ServiceChannels.OrvletTask, "respondPermission"],
    [ServiceChannels.OrvletAgent, "sendConversationCommandV4"],
    [ServiceChannels.OrvletAgent, "attachmentBeginV4"],
  ]) {
    await assert.rejects(
      channels.get(channelName)!.call("host", method, {}),
      (error: Error & { code?: string; status?: number }) =>
        error.code === TASK_WINDOW_READ_ONLY_LEASE_ERROR && error.status === 403,
    );
  }

  assert.deepEqual(calls, [
    { channel: ServiceChannels.OrvletTask, method: "getTaskSnapshot" },
    { channel: ServiceChannels.OrvletAgent, method: "conversationRowsRangeV4" },
  ]);
});

test("workspace file, Git, terminal, environment, knowledge, and attempt writes fail closed on a read-only lease", async () => {
  const { channels, calls, register } = createServerHarness();
  for (const channel of [
    ServiceChannels.File,
    ServiceChannels.Git,
    ServiceChannels.Terminal,
    ServiceChannels.Environments,
    ServiceChannels.ProjectKnowledge,
    ServiceChannels.ReviewComments,
    ServiceChannels.TaskOutputs,
    ServiceChannels.Attempts,
    ServiceChannels.WorkspaceTasks,
    ServiceChannels.Commands,
    ServiceChannels.TerminalWorkbench,
    ServiceChannels.TerminalHandoffs,
    ServiceChannels.AgentLaunchers,
    ServiceChannels.LanguageServers,
  ])
    register(channel);

  for (const [channelName, method] of [
    [ServiceChannels.File, "writeWorkspaceTextFile"],
    [ServiceChannels.File, "replaceInWorkspaceFiles"],
    [ServiceChannels.Git, "commit"],
    [ServiceChannels.Git, "createWorktree"],
    [ServiceChannels.Terminal, "create"],
    [ServiceChannels.Terminal, "write"],
    [ServiceChannels.Environments, "runSetup"],
    [ServiceChannels.ProjectKnowledge, "saveAgentsMd"],
    [ServiceChannels.ReviewComments, "add"],
    [ServiceChannels.TaskOutputs, "saveTaskOutputsToFolder"],
    [ServiceChannels.Attempts, "applyAttempt"],
    [ServiceChannels.WorkspaceTasks, "runPipeline"],
    [ServiceChannels.Commands, "writeCommandFile"],
    [ServiceChannels.TerminalWorkbench, "saveWorkflow"],
    [ServiceChannels.TerminalHandoffs, "begin"],
    [ServiceChannels.AgentLaunchers, "prepareLaunch"],
    [ServiceChannels.LanguageServers, "send"],
  ]) {
    await assert.rejects(
      channels.get(channelName)!.call("host", method, {}),
      (error: Error & { code?: string }) => error.code === TASK_WINDOW_READ_ONLY_LEASE_ERROR,
    );
  }

  assert.deepEqual(calls, [], "denied work never reaches a service implementation");
});

test("task projections remain readable while the Host controller mutation route is denied", async () => {
  const { channels, calls, register } = createServerHarness();
  register(ServiceChannels.WindowController);

  await channels.get(ServiceChannels.WindowController)!.call("host", "subscribeControllerV4", {});
  await assert.rejects(
    channels.get(ServiceChannels.WindowController)!.call("host", "mutateTask", {}),
    (error: Error & { code?: string }) => error.code === TASK_WINDOW_READ_ONLY_LEASE_ERROR,
  );
  await assert.rejects(
    channels.get(ServiceChannels.WindowController)!.call("host", "deleteArchivedTask", {}),
    (error: Error & { code?: string }) => error.code === TASK_WINDOW_READ_ONLY_LEASE_ERROR,
  );
  assert.deepEqual(calls, [
    { channel: ServiceChannels.WindowController, method: "subscribeControllerV4" },
  ]);
});

test("TeamBoard and Evaluations admit reviewed reads but reject direct state changes", async () => {
  const { channels, calls, register } = createServerHarness();
  register(ServiceChannels.TeamBoard);
  register(ServiceChannels.Evaluations);

  await channels.get(ServiceChannels.TeamBoard)!.call("host", "getTeamBoard", {});
  await channels.get(ServiceChannels.Evaluations)!.call("host", "listCases", {});

  for (const [channelName, method] of [
    [ServiceChannels.TeamBoard, "changeTeamBoard"],
    [ServiceChannels.Evaluations, "startRun"],
    [ServiceChannels.Evaluations, "addSuite"],
    [ServiceChannels.Evaluations, "saveScorer"],
  ]) {
    await assert.rejects(
      channels.get(channelName)!.call("host", method, {}),
      (error: Error & { code?: string; status?: number }) =>
        error.code === TASK_WINDOW_READ_ONLY_LEASE_ERROR && error.status === 403,
    );
  }

  assert.deepEqual(calls, [
    { channel: ServiceChannels.TeamBoard, method: "getTeamBoard" },
    { channel: ServiceChannels.Evaluations, method: "listCases" },
  ]);
});

test("Host attachment protocol accepts legacy interactive clients and validates explicit modes", () => {
  const base = {
    type: "attach-service-port",
    requestId: "request-1",
    attachmentId: "attachment-1",
    clientMode: "desktop-continuous",
    scope: { kind: "local" },
  };
  assert.equal(hostAttachServicePortMessageSchema.safeParse(base).success, true);
  assert.equal(
    hostAttachServicePortMessageSchema.safeParse({ ...base, accessMode: "read-only" }).success,
    true,
  );
  assert.equal(
    hostAttachServicePortMessageSchema.safeParse({ ...base, accessMode: "admin" }).success,
    false,
  );
  assert.equal(
    hostAttachServicePortMessageSchema.safeParse({ ...base, accessMode: "read-only", leaseWorkspacePath: "/work/a" }).success,
    true,
  );
  assert.equal(
    hostAttachServicePortMessageSchema.safeParse({ ...base, accessMode: "read-only", leaseWorkspacePath: "" }).success,
    false,
  );
});

test("attachment registry keeps read-only policy scoped to its service-port attachment", async () => {
  const calls: string[] = [];
  const liveChannels = new Map<string, Map<string, IServerChannel<string>>>();
  const registry = createWindowHostAttachmentRegistry<
    object,
    { once(event: "close", listener: () => void): unknown }
  >({
    resolveScope: () => ({ services: {}, generation: 1 }),
    expose: ({ attachmentId, accessMode }) => {
      const rawChannels = new Map<string, IServerChannel<string>>();
      const rawServer: IChannelServer<string> = {
        registerChannel(name, channel) {
          rawChannels.set(name, channel);
        },
      };
      const effectiveServer =
        accessMode === "read-only"
          ? createTaskWindowReadOnlyLeaseChannelServer(rawServer)
          : rawServer;
      effectiveServer.registerChannel(ServiceChannels.OrvletTask, {
        call(_ctx, method) {
          calls.push(`${attachmentId}:${method}`);
          return Promise.resolve(true);
        },
        listen() {
          return () => undefined;
        },
      });
      liveChannels.set(attachmentId, rawChannels);
      return { dispose() {} };
    },
  });
  const attach = (
    attachmentId: string,
    port: { once(event: "close", listener: () => void): unknown },
    accessMode?: "interactive" | "read-only",
  ) =>
    registry.attach({
      requestId: `request-${attachmentId}`,
      attachmentId,
      clientMode: "desktop-continuous",
      scope: { kind: "local" },
      ...(accessMode ? { accessMode } : {}),
      port,
    });

  attach("owner", { once() {} });
  attach("viewer", { once() {} }, "read-only");
  assert.equal(
    registry.list().find((item) => item.attachmentId === "owner")?.accessMode,
    "interactive",
  );
  assert.equal(
    registry.list().find((item) => item.attachmentId === "viewer")?.accessMode,
    "read-only",
  );

  const ownerCall = liveChannels.get("owner")!.get(ServiceChannels.OrvletTask)!;
  const viewerCall = liveChannels.get("viewer")!.get(ServiceChannels.OrvletTask)!;
  assert.equal(await ownerCall.call("host", "sendPrompt", {}), true);
  await assert.rejects(
    viewerCall.call("host", "sendPrompt", {}),
    (error: Error & { code?: string }) => error.code === TASK_WINDOW_READ_ONLY_LEASE_ERROR,
  );
  assert.deepEqual(calls, ["owner:sendPrompt"]);
  registry.dispose();
});

test("attachment close and replacement dispose the prior lease without detaching its replacement", () => {
  const disposed: string[] = [];
  const closeListeners = new Map<string, Array<() => void>>();
  const registry = createWindowHostAttachmentRegistry<
    object,
    {
      once(event: "close", listener: () => void): unknown;
    }
  >({
    resolveScope: () => ({ services: {}, generation: 1 }),
    expose: ({ attachmentId }) => ({ dispose: () => disposed.push(attachmentId) }),
  });
  const attach = (attachmentId: string) => {
    const port = {
      once(_event: "close", listener: () => void) {
        const listeners = closeListeners.get(attachmentId) ?? [];
        listeners.push(listener);
        closeListeners.set(attachmentId, listeners);
      },
    };
    registry.attach({
      requestId: `request-${attachmentId}`,
      attachmentId,
      clientMode: "desktop-continuous",
      scope: { kind: "local" },
      accessMode: "read-only",
      port,
    });
  };

  attach("viewer");
  attach("viewer");
  assert.deepEqual(disposed, ["viewer"], "replacing an attachment disposes its old service port");
  closeListeners.get("viewer")![0]!();
  assert.equal(registry.size(), 1, "a stale close cannot remove the replacement lease");
  closeListeners.get("viewer")![1]!();
  assert.equal(registry.size(), 0, "closing the current port removes its lease");
  assert.deepEqual(disposed, ["viewer", "viewer"]);
});

test("unknown methods and channels fail closed while explicitly allowed settings reads remain available", async () => {
  const { channels, calls, register } = createServerHarness();
  register(ServiceChannels.OrvletTask);
  register(ServiceChannels.Setting);

  await assert.rejects(
    channels.get(ServiceChannels.OrvletTask)!.call("host", "futureWorkspaceMutation", {}),
    (error: Error & { code?: string }) => error.code === TASK_WINDOW_READ_ONLY_LEASE_ERROR,
  );
  assert.deepEqual(await channels.get(ServiceChannels.Setting)!.call("host", "get", {}), {
    ok: true,
  });
  await assert.rejects(
    channels.get(ServiceChannels.Setting)!.call("host", "update", {}),
    (error: Error & { code?: string }) => error.code === TASK_WINDOW_READ_ONLY_LEASE_ERROR,
  );
  assert.deepEqual(calls, [{ channel: ServiceChannels.Setting, method: "get" }]);
});

test("every ServiceChannels entry and an unrecognized channel deny unclassified RPC calls", async () => {
  const { channels, calls, register } = createServerHarness();
  for (const channelName of Object.values(ServiceChannels)) register(channelName);
  register("future-service-channel");

  for (const channelName of [...Object.values(ServiceChannels), "future-service-channel"]) {
    await assert.rejects(
      channels.get(channelName)!.call("host", "unclassifiedMethod", {}),
      (error: Error & { code?: string; status?: number }) =>
        error.code === TASK_WINDOW_READ_ONLY_LEASE_ERROR && error.status === 403,
      `${channelName} must not bypass the lease without a read allowlist`,
    );
  }

  assert.deepEqual(calls, [], "unclassified calls never reach a service implementation");
});

test("view-loading reads found by the real Electron run are admitted while their setters stay denied", async () => {
  const { channels, calls, register } = createServerHarness({ workspacePath: "/leased" });
  const reads: Array<[string, string]> = [
    [ServiceChannels.System, "getFolderTrust"],
    [ServiceChannels.System, "getProjectFolders"],
    [ServiceChannels.System, "info"],
    [ServiceChannels.ModelSelection, "getView"],
    [ServiceChannels.ProviderSettings, "getView"],
    [ServiceChannels.ProviderSettings, "getOrvletEngineState"],
    [ServiceChannels.ClientConfig, "getSnapshot"],
    [ServiceChannels.Walkthroughs, "getWalkthrough"],
    [ServiceChannels.SettingsSync, "getFirstRunPromptState"],
    [ServiceChannels.PullRequestWatch, "listWatches"],
    [ServiceChannels.PluginManagement, "listPluginSurfaces"],
    [ServiceChannels.ExternalAgents, "listAgents"],
  ];
  const writes: Array<[string, string]> = [
    [ServiceChannels.System, "setFolderTrust"],
    [ServiceChannels.System, "setProjectFolders"],
    [ServiceChannels.SettingsSync, "markFirstRunPromptHandled"],
    [ServiceChannels.OrvletAgent, "syncAppRuntimePreferences"],
    // Runs workspace extension code to render status widgets, so it is not a pure read.
    [ServiceChannels.OrvletAgent, "listExtensionWidgets"],
  ];
  for (const name of new Set([...reads, ...writes].map(([channel]) => channel))) register(name);
  for (const [channel, method] of reads) {
    assert.deepEqual(await channels.get(channel)!.call("host", method, { workspacePath: "/leased" }), { ok: true });
  }
  const dispatched = calls.length;
  for (const [channel, method] of writes) {
    await assert.rejects(
      channels.get(channel)!.call("host", method, {}),
      (error: Error & { code?: string }) => error.code === TASK_WINDOW_READ_ONLY_LEASE_ERROR,
    );
  }
  assert.equal(calls.length, dispatched, "denied writes never reach their service");
});

test("workspace-scoped settings reads are limited to the leased workspace", async () => {
  const scoped: Array<[string, string]> = [
    [ServiceChannels.System, "getFolderTrust"],
    [ServiceChannels.System, "getProjectFolders"],
    [ServiceChannels.PullRequestWatch, "listWatches"],
  ];
  const leased = createServerHarness({ workspacePath: "/work/a" });
  for (const name of new Set(scoped.map(([channel]) => channel))) leased.register(name);
  const denied = (error: Error & { code?: string }) => error.code === TASK_WINDOW_READ_ONLY_LEASE_ERROR;
  for (const [channel, method] of scoped) {
    const call = (arg: unknown) => leased.channels.get(channel)!.call("host", method, arg);
    assert.deepEqual(await call({ workspacePath: "/work/a" }), { ok: true });
    await assert.rejects(call({ workspacePath: "/work/b" }), denied, `${method}: another workspace`);
    await assert.rejects(call({}), denied, `${method}: the global view`);
    await assert.rejects(call(undefined), denied, `${method}: no argument`);
    // A remote identity for the same path is a different workspace.
    await assert.rejects(call({ workspacePath: "/work/a", workspaceIdentity: "remote:ssh:host:22:u:/work/a" }), denied);
  }
  assert.equal(leased.calls.length, scoped.length, "only the leased workspace's reads reach a service");

  const unnamed = createServerHarness();
  unnamed.register(ServiceChannels.System);
  await assert.rejects(unnamed.channels.get(ServiceChannels.System)!.call("host", "getFolderTrust", { workspacePath: "/work/a" }), denied);
  assert.deepEqual(await unnamed.channels.get(ServiceChannels.System)!.call("host", "info", {}), { ok: true });
});


test("row 3210: leased viewers admit origin discovery and commit reads, never Git writes", async () => {
  const { channels, calls, register } = createServerHarness({ workspacePath: "/repo" });
  register(ServiceChannels.Git);
  for (const method of ["getRemoteOrigins", "getReviewBranchCommits", "resolveReviewCommit"]) {
    assert.deepEqual(await channels.get(ServiceChannels.Git)!.call("host", method, { workspacePath: "/repo" }), { ok: true });
  }
  await assert.rejects(channels.get(ServiceChannels.Git)!.call("host", "commit", { workspacePath: "/repo" }));
  assert.equal(calls.length, 3);
});
