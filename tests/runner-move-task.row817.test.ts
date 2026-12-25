// Ledger row 817 (specs/cloud-runner-sessions.md, "Desktop: Move to runner"): a local task moves to a
// self-hosted SSH runner and continues there, and after a restart the runner task reattaches under its
// remote identity. No vendor-hosted execution: the runner is an unprivileged OpenSSH server on
// 127.0.0.1 and both agents answer through a scripted model on 127.0.0.1.
//
// One process composes the production pieces of a desktop window: the local agent service with a
// real agent (the built CLI over stdio), the move order (packages/ui runMoveTaskToRunner, the runner
// choice and the identity check), the window Host's copy service registered on each SSH connection
// of the window Host's connection registry (registerRunnerHandoffHostService with the Host's local
// task check) and attached to the renderer over a MessagePort ChannelServer with the per-attachment
// override, the renderer's merge of that session (buildRemoteWorkspaceSessionServices, as main.tsx)
// in the remote workspace session store, the dialog's copy step (copyProjectOverRunnerSession), the
// start through the window event (requestStartSuggestedTask) and Root's bridge
// (startSuggestedTaskFromRoot, resolveNewTaskTargetFromRequest), the remote backends
// (createRemoteBackend + connectRemote: detect, deploy from the local release, remote server,
// handshake, remote agent), the renderer's remote history, tab store, restore and reconnect helpers
// and the host-key confirmation loop. Not here: the Electron IPC between renderer, Main and Host,
// Remote connection's own folder step (selectFolder below mirrors it) and the composer's send
// (the test sends the new task's first message as the composer does: createSession, sendText).
//
// Opt-in (needs /usr/sbin/sshd, the built CLI and a local remote asset release; nothing touches
// ~/.ssh or ~/.orvlet):
//   ORVLET_TEST_SSHD=1 pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test tests/runner-move-task.row817.test.ts
// ORVLET_TEST_REMOTE_RELEASE_VERSION=<version> uses an existing release under
// packages/desktop/remote-assets/releases when the current release identity is not built.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { userInfo } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import type { AppSettings, OrvletMessageWithParts, RemoteTarget, RemoteWorkspaceSessionEntry, SshHostKeyProblem } from "../packages/shared/src/index.ts";
import type { IServiceAccessor } from "../packages/services/src/index.ts";
import { startTestSshd, sshdAvailable, withoutSshAgent } from "./support/unprivilegedSshd.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const RELEASE_VERSION =
  process.env.ORVLET_TEST_REMOTE_RELEASE_VERSION?.trim() ||
  ((await import("../scripts/release-version.mjs")).resolveReleaseIdentity(
    JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")),
  ).appVersion as string);
// The remote server checks that its deployed version equals the client's build version.
(globalThis as { __ORVLET_VERSION__?: string }).__ORVLET_VERSION__ = RELEASE_VERSION;
const RELEASE_DIR = join(REPO_ROOT, "packages", "desktop", "remote-assets", "releases", RELEASE_VERSION);
const CLI = join(REPO_ROOT, "apps", "orvlet-cli", "packages", "cli", "dist", "orvlet.cjs");
const enabled = process.env.ORVLET_TEST_SSHD === "1" && sshdAvailable && existsSync(RELEASE_DIR) && existsSync(CLI);

const { createRemoteBackend } = await import("../packages/server/src/remote/create-backend.ts");
const { connectRemote } = await import("../packages/server/src/remote/connect.ts");
const { SshKnownHosts } = await import("../packages/shared/src/node.ts");
const shared = await import("../packages/shared/src/index.ts");
const { createWindowRemoteConnectionRegistry } = await import("../packages/desktop/src/host/windowRemoteConnectionRegistry.ts");
const { createLocalTaskCheck, registerRunnerHandoffHostService, runnerHandoffChannelOverride } = await import(
  "../packages/desktop/src/host/runnerHandoffHost.ts"
);
const { ChannelServer, MessagePortProtocol } = await import("../packages/rpc/src/index.ts");
const { ServiceCollection } = await import("../packages/services/src/collection.ts");
const { IRunnerHandoffService } = await import("../packages/services/src/runner-handoff/runnerHandoff.ts");
const { createMessagePortServiceConnection } = await import("../packages/client/src/messageport.ts");
const { buildRemoteWorkspaceSessionServices } = await import("../packages/desktop/src/renderer/src/remoteWorkspaceSessionServices.ts");
const { copyProjectOverRunnerSession } = await import("../packages/ui/src/runner-handoff/runnerHandoffCopy.ts");
const { addSuggestedTaskStartListener, requestStartSuggestedTask } = await import("../packages/ui/src/lib/suggestedTaskStart.ts");
const { restorePersistedRemoteWorkspaceSessions, buildRemoteWorkspacePersistPatch } = await import("../packages/ui/src/root/remoteWorkspaceSessionPersistence.ts");
const { reconnectRemoteWorkspaceHistoryEntry, isRemoteWorkspaceTabOpen } = await import("../packages/ui/src/root/reconnectRemoteWorkspaceHistoryEntry.ts");
const {
  buildRemoteWorkspaceIdentity,
  buildRemoteWorkspaceSessionMutation,
  buildWorkspaceSessionKey,
  getRemoteWorkspaceSessionEntries,
  createRemoteTargetFromSnapshot,
  removeRemoteWorkspaceSessionEntries,
} = await import("../packages/ui/src/lib/remoteWorkspaceHistory.ts");
const { connectWithHostKeyConfirmation } = await import("../packages/ui/src/lib/sshHostKeyConfirmation.ts");
const { createTabStore, isWorkspaceTab } = await import("../packages/ui/src/store/tabStore.ts");
const { listRunnerChoices, runMoveTaskToRunner, runnerFolderName } = await import("../packages/ui/src/runner-handoff/moveTaskToRunner.ts");
const { resolveNewTaskTargetFromRequest, startSuggestedTaskFromRoot } = await import("../packages/ui/src/root/useRootWorkspaceActions.ts");
const { registerRemoteWorkspaceSession, unregisterRemoteWorkspaceSession, getRemoteWorkspaceSession } = await import(
  "../packages/ui/src/store/remoteWorkspaceSessionStore.ts"
);
const { createOrvletAgentService } = await import("../packages/services/src/orvlet-agent/orvletAgentService.ts");
const { setDataBaseDir } = await import("../packages/services/src/paths.ts");
const { createAcpHome } = await import("../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts");

const exec = promisify(execFile);
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** The runner's Orvlet server processes (deployed under the runner HOME), by pid and command. */
async function runnerServerProcesses(runnerHome: string): Promise<Array<{ pid: number; command: string }>> {
  const { stdout } = await exec("ps", ["-axo", "pid=,command="]);
  return stdout.split("\n").flatMap((line) => {
    const match = /^\s*(\d+)\s+(.*)$/u.exec(line);
    return match && match[2]!.includes(`${runnerHome}/.orvlet/server/`) ? [{ pid: Number(match[1]), command: match[2]! }] : [];
  });
}

/**
 * The runner loses a task (its session store was cleaned while nothing was connected): every file
 * of the runner's Orvlet data that names the session, and the SQLite session index with it, is
 * removed. Returns the removed paths. Nothing under the deployed server is touched.
 */
async function expireRunnerSession(runnerHome: string, sessionId: string): Promise<string[]> {
  const dataDir = join(runnerHome, ".orvlet");
  const { stdout } = await exec("grep", ["-rl", "--exclude-dir=server", "--exclude-dir=tmp", sessionId, dataDir]).catch((error: { stdout?: string }) => ({ stdout: error.stdout ?? "" }));
  const removed = new Set<string>();
  for (const file of stdout.split("\n").map((line) => line.trim()).filter(Boolean)) {
    const relative = file.slice(dataDir.length + 1).split("/");
    const sessionDirIndex = relative.findIndex((segment) => segment.includes(sessionId));
    const target = sessionDirIndex >= 0 ? join(dataDir, ...relative.slice(0, sessionDirIndex + 1)) : file;
    removed.add(target);
  }
  for (const target of removed) await rm(target, { recursive: true, force: true });
  // SQLite side files of a removed database.
  for (const target of [...removed]) for (const suffix of ["-wal", "-shm", "-journal"]) await rm(`${target}${suffix}`, { force: true });
  return [...removed];
}
const MOVED_MARKER = "This task was moved to this machine";
// The local turn is long enough that the runner task's first message is close to the 200,000
// character conversation bound, so the whole route carries a prompt of that size.
const LOCAL_TURN_TEXT = `Plan the parser [[LOCAL-TURN]] ${"p".repeat(194_000)} [[FILLER-END]]`;

type HostScope = InstanceType<typeof ServiceCollection>;

/**
 * One Host scope attached to the renderer as the window Host does it (exposeServicesOnMessagePort):
 * a ChannelServer on a MessagePort with the attachment's overrides, and the renderer's
 * RemoteServiceAccess (createMessagePortServiceConnection) for the other end.
 */
function attachHostScope(services: HostScope, clientMode = "desktop-continuous") {
  const { port1, port2 } = new MessageChannel();
  const protocol = new MessagePortProtocol(port1 as never);
  const server = new ChannelServer(protocol, "host", 1000);
  const overrides = new Map<string, unknown>();
  const runnerHandoffOverride = runnerHandoffChannelOverride(clientMode);
  if (runnerHandoffOverride) overrides.set(IRunnerHandoffService.channelName, runnerHandoffOverride);
  services.exposeOnChannelServer(server, overrides);
  const renderer = createMessagePortServiceConnection(port2 as never);
  return {
    services: renderer.services as IServiceAccessor,
    dispose: () => {
      renderer.dispose();
      server.dispose();
      protocol.disconnect();
      port1.close();
      port2.close();
    },
  };
}

async function waitFor<T>(read: () => T | undefined | Promise<T | undefined>, what: string, timeoutMs = 90_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}.`);
    await sleep(200);
  }
}

type ModelTurnKind = "local" | "runner" | "runner-after-tool" | "reattach" | "held" | "steer" | "dup" | "other";

/** One scripted OpenAI-compatible model on 127.0.0.1 for both agents (the runner is this Mac). */
async function startModel() {
  const turns: Array<{ kind: ModelTurnKind; body: string }> = [];
  // A `[[HOLD]]` turn answers only when the test releases it. A held request the agent aborts
  // before that (the user's Stop) is counted and never answered.
  const holds: Array<() => void> = [];
  let aborted = 0;
  const server: Server = createServer((request, response) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown>;
      if (!String(request.url).includes("/chat/completions")) {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ object: "list", data: [{ id: "fixture-model", object: "model" }] }));
        return;
      }
      const offersTools = Array.isArray(body.tools) && body.tools.length > 0;
      const messages = (body.messages ?? []) as Array<{ role: string; content?: unknown }>;
      const lastUserIndex = messages.map((message) => message.role).lastIndexOf("user");
      const lastUser = JSON.stringify(messages[lastUserIndex]?.content ?? "");
      const toolResults = messages.slice(lastUserIndex + 1).filter((message) => message.role === "tool").length;
      let text = "Fixture title";
      let toolCall: { name: string; arguments: Record<string, unknown> } | undefined;
      if (offersTools) {
        const raw = JSON.stringify(body);
        // The runner's first message quotes the local turn, so it is recognized first.
        if (lastUser.includes(MOVED_MARKER) && toolResults === 0) {
          turns.push({ kind: "runner", body: raw });
          toolCall = { name: "Read", arguments: { file_path: "src/app.ts" } };
        } else if (lastUser.includes(MOVED_MARKER)) {
          turns.push({ kind: "runner-after-tool", body: raw });
          text = "Continuing on the runner. [[RUNNER-ANSWER]]";
        } else if (lastUser.includes("[[LOCAL-TURN]]")) {
          turns.push({ kind: "local", body: raw });
          text = "Local plan: tokenize first, then parse. [[LOCAL-ANSWER]]";
        } else if (lastUser.includes("[[AFTER-REATTACH]]")) {
          turns.push({ kind: "reattach", body: raw });
          text = "Runner continued after reattach. [[REATTACH-ANSWER]]";
        } else if (lastUser.includes("[[HOLD]]")) {
          turns.push({ kind: "held", body: raw });
          let closed = false;
          request.once("close", () => {
            closed = true;
          });
          await new Promise<void>((release) => holds.push(release));
          if (closed || response.destroyed) {
            aborted += 1;
            return;
          }
          text = "Held turn finished. [[HELD-ANSWER]]";
        } else if (lastUser.includes("[[STEER]]")) {
          turns.push({ kind: "steer", body: raw });
          text = "Steered on the runner. [[STEER-ANSWER]]";
        } else if (lastUser.includes("[[DUP]]")) {
          turns.push({ kind: "dup", body: raw });
          text = "Answered once. [[DUP-ANSWER]]";
        } else {
          turns.push({ kind: "other", body: raw });
          text = "OK";
        }
      }
      const base = { id: "fixture", created: 1, model: "fixture-model" };
      if (!body.stream) {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ ...base, object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
        return;
      }
      response.writeHead(200, { "content-type": "text/event-stream" });
      const send = (delta: Record<string, unknown>, finish: string | null = null) =>
        response.write(`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
      if (toolCall) {
        send({ role: "assistant", tool_calls: [{ index: 0, id: `call_${randomUUID().slice(0, 8)}`, type: "function", function: { name: toolCall.name, arguments: JSON.stringify(toolCall.arguments) } }] });
        send({}, "tool_calls");
      } else {
        send({ role: "assistant", content: text });
        send({}, "stop");
      }
      response.end("data: [DONE]\n\n");
    })().catch((error) => {
      if (!response.headersSent) response.writeHead(500);
      response.end(String(error));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    port: (server.address() as { port: number }).port,
    turns,
    /** Lets every held `[[HOLD]]` request answer (or notice that the agent already aborted it). */
    release: () => {
      for (const release of holds.splice(0)) release();
    },
    aborted: () => aborted,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    },
  };
}

function providerConfig(modelPort: number) {
  return JSON.stringify({
    schemaVersion: 1,
    config: {
      providerConfigRules: {
        providerRules: [
          {
            providerId: "fixture",
            templateId: "local-openai-compatible",
            providerName: "Runner fixture",
            enabled: true,
            config: {
              group: "standard-personal",
              access: { type: "api-key" },
              api: { type: "openai-chat-completions", baseUrl: `http://127.0.0.1:${modelPort}/v1` },
              personalModelIds: ["fixture-model"],
            },
          },
        ],
      },
      modelConfigRules: { providerModelRules: [], manualProviderModelRules: [] },
      defaultModelSelection: { providerId: "fixture", modelId: "fixture-model" },
    },
  });
}

type AgentService = IServiceAccessor["orvletAgentService"];
type Row = { kind: string; text?: string };

async function rowsOf(agent: AgentService, workspacePath: string, sessionId: string): Promise<Row[]> {
  const page = await agent.conversationRowsRangeV4({ workspacePath, sessionId, limit: 100 } as never);
  return (page as { rows: Row[] }).rows;
}

function hasAssistantText(rows: Row[], marker: string): boolean {
  return rows.some((row) => row.kind === "assistantText" && (row.text ?? "").includes(marker));
}

/** The v4 handshake and runtime-preference answers a window gives an agent (remoteWorkspaceServiceCollection for a remote one). */
async function attachAgent(agent: AgentService, clientId: string): Promise<{ dispose(): void }> {
  const hello = await agent.helloConversationV4();
  await agent.initializeConversationV4({
    kind: "clientHello",
    protocolVersion: (hello as { protocolVersion: number }).protocolVersion,
    clientId,
    clientKind: "desktop",
    appVersion: RELEASE_VERSION,
    capabilities: { workspaceHookReviewUi: true },
  } as never);
  return agent.onDynamicSessionRuntimePreferencesRequest()((request) => {
    void agent.respondSessionRuntimePreferences({
      requestId: request.requestId,
      resolution: {
        status: "resolved",
        preferences: { askUserQuestionAutoResolutionEnabled: false, nativeSearchEnhancementsEnabled: true, memoryEnabled: false },
      },
    } as never);
  });
}

function command(agent: AgentService, workspacePath: string, clientId: string, type: string, sessionId: string | null, payload: Record<string, unknown>) {
  return agent.sendConversationCommandV4({
    workspacePath,
    envelope: { commandId: randomUUID(), clientId, sessionId, type, payload, issuedAt: Date.now() } as never,
  }) as Promise<{ status: string; result?: { sessionId?: string } }>;
}

/** One desktop window across one app run: its window Host registry, renderer tab store and saved settings. */
function startAppRun(params: {
  settingsJson: string;
  knownHostsStore: string;
  answerHostKey: (problem: SshHostKeyProblem) => boolean;
  /** The Local Host's own task index (task id → project path) its local task check reads. */
  localTasks?: ReadonlyMap<string, string>;
}) {
  const knownHosts = new SshKnownHosts({ orvletStorePath: params.knownHostsStore, readOnlyFiles: [] });
  // The services the Host registers on each connection (createWindowRemoteConnectionHandle), by the
  // connection's remote services object the registry hands out for its scopes.
  const hostScopes = new WeakMap<object, HostScope>();
  const registry = createWindowRemoteConnectionRegistry<IServiceAccessor>({
    createId: randomUUID,
    // The window Host's connection handle (packages/desktop/src/host/index.ts): the remote
    // connection's services, plus the Move to runner copy service the Host registers on an SSH
    // connection (registerRunnerHandoffHostService on that connection's backend).
    connect: async ({ target, remoteAssets, signal }) => {
      const closeListeners = new Set<(event: { exitCode: number | null; signal: string | null }) => void>();
      const backend = await createRemoteBackend(target, { hostKeys: { knownHosts }, signal });
      const connection = await connectRemote(backend, {
        ...remoteAssets,
        signal,
        appVersion: RELEASE_VERSION,
        clientId: `row817-${randomUUID()}`,
        deployLockMode: "caller-serialized",
        onDidRemoteClose: ({ code }) => {
          for (const listener of closeListeners) listener({ exitCode: code, signal: null });
        },
      });
      const hostScope = new ServiceCollection();
      registerRunnerHandoffHostService(hostScope, target, backend, {
        isLocalTask: createLocalTaskCheck(() => ({
          getTaskMeta: async ({ workspacePath, taskId }) =>
            (params.localTasks?.get(taskId) === workspacePath ? { taskId, workspacePath } : null) as never,
        })),
      });
      hostScopes.set(connection.services, hostScope);
      return {
        services: connection.services,
        dispose: () => connection.disposeAndWait({ timeoutMs: 10_000 }),
        onDidClose: (listener) => {
          closeListeners.add(listener);
          return { dispose: () => closeListeners.delete(listener) };
        },
      };
    },
  });
  const tabStoreApi = createTabStore(null);
  let settings = JSON.parse(params.settingsJson) as AppSettings;
  let remoteSessions: RemoteWorkspaceSessionEntry[] = getRemoteWorkspaceSessionEntries(settings);
  const prompts: SshHostKeyProblem[] = [];
  const toasts: string[] = [];
  const persist = () => {
    settings = { ...settings, ...buildRemoteWorkspacePersistPatch(tabStoreApi.getState(), remoteSessions) };
  };
  const commit = async (mutation: ReturnType<typeof buildRemoteWorkspaceSessionMutation>) => {
    remoteSessions = mutation.nextRemoteSessions;
    persist();
    return mutation.entry;
  };
  /** IPlatformService.connectRemote → Main → Host ConnectRemoteWorkspace, with the host-key prompt loop. */
  const connectTarget = async (target: RemoteTarget, requestId: string = randomUUID(), context?: { workspacePath: string; workspaceIdentity?: string }) => {
    const result = await connectWithHostKeyConfirmation(
      target,
      async (attemptTarget) => {
        const workspacePath = context?.workspacePath ?? "/";
        try {
          const descriptor = await registry.connect({
            requestId,
            target: attemptTarget,
            remoteAssets: { localAssetReleaseDir: RELEASE_DIR },
            workspacePath,
            workspaceIdentity: context?.workspaceIdentity ?? shared.buildRemoteWorkspaceIdentity(workspacePath, attemptTarget),
          });
          return { success: true, value: descriptor.remoteSessionId };
        } catch (error) {
          return { success: false, error: error instanceof Error ? error.message : String(error) };
        }
      },
      async (problem) => {
        prompts.push(problem);
        return params.answerHostKey(problem);
      },
    );
    if (!result.success || !result.value) throw new Error(result.error || "Connection failed");
    return result.value;
  };
  const servicesFor = (remoteSessionId: string): IServiceAccessor => {
    const session = registry.getSession(remoteSessionId);
    assert.ok(session?.workspacePath && session.workspaceIdentity, `no logical session ${remoteSessionId}`);
    return registry.resolveScopedServices({
      kind: "remote",
      remoteSessionId,
      workspacePath: session.workspacePath,
      workspaceIdentity: session.workspaceIdentity,
    });
  };
  /** Remote connection's "choose this folder" (selectRemoteWorkspaceProjectFromDialog): resolve, bind, save, add the tab. */
  const selectFolder = async (remoteSessionId: string, target: RemoteTarget, folder: string) => {
    const canonicalPath = await servicesFor(remoteSessionId).fileService.resolvePath({ path: folder });
    const workspaceIdentity = buildRemoteWorkspaceIdentity(canonicalPath, target);
    await registry.bindWorkspaceContext({ remoteSessionId, workspacePath: canonicalPath, workspaceIdentity });
    await commit(buildRemoteWorkspaceSessionMutation({ remoteSessions, workspacePath: canonicalPath, workspaceIdentity, target, lastConnectionStatus: "connected", touchOpenedAt: true }));
    tabStoreApi.getState().addTab(canonicalPath, { remoteSessionId, remoteTarget: shared.stripRemoteTargetSecrets(target), workspaceIdentity });
    persist();
    return { workspacePath: canonicalPath, workspaceIdentity, remoteSessionId };
  };
  const workspaceTabs = () => tabStoreApi.getState().tabs.filter(isWorkspaceTab);
  // The window's own (local scope) Host services as the renderer sees them; the copy channel is
  // never registered there.
  const windowScope = attachHostScope(new ServiceCollection());
  const rendererSessions = new Map<string, { dispose(): void }>();
  /**
   * Main hands the renderer a MessagePort for a new remote session; the renderer merges it with its
   * own services and registers it (main.tsx registerRemoteWorkspaceServicePort).
   */
  const attachRendererSession = (remoteSessionId: string, target: RemoteTarget) => {
    const hostScope = hostScopes.get(servicesFor(remoteSessionId));
    assert.ok(hostScope, `the Host registered services on the connection of ${remoteSessionId}`);
    const remote = attachHostScope(hostScope);
    rendererSessions.set(remoteSessionId, remote);
    registerRemoteWorkspaceSession({
      sessionId: remoteSessionId,
      target,
      services: buildRemoteWorkspaceSessionServices(windowScope.services, remote.services, target),
      dispose: () => remote.dispose(),
    });
  };
  /** Remote connection's cancel (handleCancelRemoteProject): dispose the session, unregister it. */
  const cancelSession = async (remoteSessionId: string) => {
    try {
      await registry.disposeSession(remoteSessionId);
    } finally {
      unregisterRemoteWorkspaceSession(remoteSessionId);
      rendererSessions.delete(remoteSessionId);
    }
  };
  return {
    windowScope,
    attachRendererSession,
    cancelSession,
    registry,
    prompts,
    toasts,
    workspaceTabs,
    remoteSessions: () => remoteSessions,
    servicesFor,
    connectTarget,
    selectFolder,
    tabFor: (workspaceIdentity: string) => workspaceTabs().find((tab) => tab.workspaceIdentity === workspaceIdentity),
    addLocalTab: (path: string) => {
      tabStoreApi.getState().addTab(path);
      persist();
    },
    /** Closing a remote workspace for good: its tab and its remote history entry (the sidebar's close on a disconnected remote workspace). */
    forget: (workspaceIdentity: string) => {
      const keys = remoteSessions.filter((entry) => entry.workspaceIdentity === workspaceIdentity).map((entry) => buildWorkspaceSessionKey(entry));
      remoteSessions = removeRemoteWorkspaceSessionEntries(remoteSessions, keys).nextRemoteSessions;
      const tab = tabStoreApi.getState().tabs.find((candidate) => isWorkspaceTab(candidate) && candidate.workspaceIdentity === workspaceIdentity);
      if (tab) tabStoreApi.getState().closeTab(tab.id);
      persist();
    },
    restore: () => restorePersistedRemoteWorkspaceSessions({ settings, tabStoreApi }),
    /** The sidebar's Reconnect on a restored tab. */
    reconnect: async (workspaceIdentity: string) => {
      const sessionEntry = remoteSessions.find((entry) => entry.workspaceIdentity === workspaceIdentity);
      assert.ok(sessionEntry, `no saved entry for ${workspaceIdentity}`);
      await reconnectRemoteWorkspaceHistoryEntry({
        sessionEntry,
        activateTabByPath: (path, options) => tabStoreApi.getState().activateTabByPath(path, options),
        setReconnectingRemoteWorkspaceKeys: () => undefined,
        loadCredential: async () => null,
        connectRemoteWorkspaceTarget: connectTarget,
        resolveRemoteWorkspaceCanonicalPath: async (remoteSessionId, path) => servicesFor(remoteSessionId).fileService.resolvePath({ path }),
        disposeRemoteWorkspaceSession: (remoteSessionId) => registry.disposeSession(remoteSessionId),
        bindRemoteWorkspacePath: () => undefined,
        bindRemoteWorkspaceIdentity: () => undefined,
        upsertWorkspaceTab: (path, options) => {
          tabStoreApi.getState().ensureWorkspaceTab(path, options);
        },
        commitRemoteWorkspaceSessionMutation: commit,
        getRemoteSessions: () => remoteSessions,
        logger: { warn: () => undefined },
        toast: ((message: string) => {
          toasts.push(message);
        }) as never,
        shouldKeepReconnectedWorkspace: (workspace) => isRemoteWorkspaceTabOpen(tabStoreApi.getState().tabs, workspace),
        options: { activateWorkspaceAfterReconnect: true, showErrorToast: true },
      });
    },
    /** Quit: the window Host disposes every connection; returns settings.json as written. */
    quit: async (): Promise<string> => {
      persist();
      for (const remoteSessionId of rendererSessions.keys()) unregisterRemoteWorkspaceSession(remoteSessionId);
      rendererSessions.clear();
      windowScope.dispose();
      await registry.dispose();
      return JSON.stringify(settings);
    },
  };
}

test("a local task moves to an SSH runner, continues there and reattaches under its remote identity after a restart", { skip: !enabled, timeout: 900_000 }, async () => {
  await withoutSshAgent(async () => {
    const model = await startModel();
    const sshd = await startTestSshd();
    const acp = await createAcpHome(model.port);
    acp.home = await realpath(acp.home);
    let localAgent: ReturnType<typeof createOrvletAgentService> | undefined;
    const runs: Array<{ quit(): Promise<string> }> = [];
    try {
      // ---- The local task: a Git project with uncommitted work and a secret file, one finished turn.
      setDataBaseDir(acp.home);
      const project = join(acp.home, "project");
      const git = (...args: string[]) => exec("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: project });
      await git("init", "-q", "-b", "main");
      await mkdir(join(project, "src"), { recursive: true });
      await writeFile(join(project, "src", "app.ts"), "export const answer = 1;\n");
      await git("add", "-A");
      await git("commit", "-q", "-m", "initial");
      await writeFile(join(project, "src", "app.ts"), "export const answer = 42; // uncommitted on the Mac\n");
      await writeFile(join(project, ".env"), "API_TOKEN=local-secret-value\n");
      const statusBefore = (await git("status", "--porcelain")).stdout;
      localAgent = createOrvletAgentService({
        modelSelectionReadinessSource: {
          getView: async () => ({ revision: "1", providers: [{ providerId: "fixture", models: [{ modelId: "fixture-model" }] }] }) as never,
        },
        commandResolver: () => ({
          command: process.execPath,
          args: [CLI, "app-server", "--stdio"],
          cwd: project,
          env: { ...acp.env, ORVLET_LOCAL_RUNTIME_DETECTION: "off", ORVLET_MANAGED_REQUIREMENTS_FILE: join(acp.home, "absent.json") },
        }),
      } as never);
      const local = localAgent as unknown as AgentService;
      const localPreferences = await attachAgent(local, "row817-local");
      const created = await command(local, project, "row817-local", "createSession", null, { workspaceId: project, config: { mode: "build" } });
      assert.equal(created.status, "accepted", JSON.stringify(created));
      const localSessionId = created.result!.sessionId!;
      assert.equal((await command(local, project, "row817-local", "sendText", localSessionId, { text: LOCAL_TURN_TEXT })).status, "accepted");
      // The in-process Local Host service reads through readSession (rows need an RPC port's trusted connection).
      await waitFor(async () => {
        const snapshot = (await local.readSession({ workspacePath: project, sessionId: localSessionId } as never)) as { session: { status?: string }; messages: unknown[] };
        return snapshot.session.status === "idle" && JSON.stringify(snapshot.messages).includes("[[LOCAL-ANSWER]]") ? true : undefined;
      }, "the local turn");
      const localBefore = (await local.readSession({ workspacePath: project, sessionId: localSessionId } as never)) as { messages: OrvletMessageWithParts[] };
      localPreferences.dispose();

      // ---- The runner: an SSH host the user owns, with its own provider configuration.
      const runnerProviderConfig = providerConfig(model.port);
      await mkdir(join(sshd.home, ".orvlet", "v2"), { recursive: true });
      await writeFile(join(sshd.home, ".orvlet", "v2", "provider_config.json"), runnerProviderConfig);
      await mkdir(join(sshd.home, "existing"), { recursive: true });
      const knownHostsStore = join(acp.home, "orvlet-data", "ssh", "known_hosts");
      const username = userInfo().username;
      const target: RemoteTarget = { kind: "ssh", host: "127.0.0.1", port: sshd.port, username, privateKeyPath: sshd.clientKey };
      const realFingerprint = await sshd.fingerprint();

      // ---- Run 1: the user once opened a folder on the host with Remote connection, so it is a runner.
      const run1 = startAppRun({
        settingsJson: JSON.stringify({ lastWorkspaceSession: [], lastActiveTabIndex: 0 }),
        knownHostsStore,
        answerHostKey: (problem) => problem.fingerprint === realFingerprint,
        localTasks: new Map([[localSessionId, project]]),
      });
      runs.push(run1);
      run1.addLocalTab(project);
      await run1.selectFolder(await run1.connectTarget(target), target, join(sshd.home, "existing"));
      assert.equal(run1.prompts.length, 1, "the unknown host key was confirmed once");
      const runners = listRunnerChoices(run1.remoteSessions());
      assert.equal(runners.length, 1);
      assert.equal(runners[0]!.label, `${username}@127.0.0.1:${sshd.port}`);

      // ---- Move to runner (production order; the dialog's dependencies wired to this window).
      type CreateRequest = { initialPrompt?: string; submitInitialPrompt?: boolean; targetWorkspace?: { workspacePath: string; workspaceIdentity?: string; remoteSessionId?: string } };
      const newTasks: Array<{ source: string; request: CreateRequest }> = [];
      // The desktop window: requestStartSuggestedTask dispatches on window and Root's listener takes it.
      const globals = globalThis as { window?: unknown };
      const previousWindow = globals.window;
      globals.window = new EventTarget();
      const removeStartListener = addSuggestedTaskStartListener((request) =>
        startSuggestedTaskFromRoot(request, (source, createRequest) => {
          newTasks.push({ source, request: createRequest as CreateRequest });
        }),
      );
      let outcome: Awaited<ReturnType<typeof runMoveTaskToRunner>>;
      try {
        outcome = await runMoveTaskToRunner(
          {
            readSession: (params) => local.readSession(params as never) as never,
            // IPlatformService.connectRemote: the Host connects, then the renderer registers the session's port.
            connectRunner: async (choice) => {
              const connectTarget = createRemoteTargetFromSnapshot(choice.target, { password: null, privateKeyPassphrase: null });
              const remoteSessionId = await run1.connectTarget(connectTarget);
              run1.attachRendererSession(remoteSessionId, connectTarget);
              return remoteSessionId;
            },
            copyProject: copyProjectOverRunnerSession,
            openRunnerWorkspace: (remoteSessionId, remotePath) => run1.selectFolder(remoteSessionId, target, remotePath),
            closeConnection: run1.cancelSession,
            startTask: requestStartSuggestedTask,
          },
          { workspacePath: project, sessionId: localSessionId },
          { runner: runners[0]!, runnerParentPath: "~/orvlet-runner", includeSecretFiles: false, nextStep: "Check the parser input next. [[NEXT-STEP]]" },
        );
      } finally {
        removeStartListener();
        globals.window = previousWindow;
      }
      assert.equal(outcome.status, "started", JSON.stringify(outcome));
      assert.equal(run1.prompts.length, 1, "the stored host key is reused for the move");
      const moved = (outcome as { workspace: { workspacePath: string; workspaceIdentity: string; remoteSessionId: string } }).workspace;
      const runnerFolder = await realpath(join(sshd.home, "orvlet-runner", runnerFolderName(project, localSessionId)));
      assert.equal(moved.workspacePath, runnerFolder);
      assert.equal(moved.workspaceIdentity, `remote:ssh:127.0.0.1:${sshd.port}:${username}:${runnerFolder}`);
      assert.notEqual(moved.workspaceIdentity, runnerFolder, "never a local path");
      // The copy went through the SSH session's own Host connection, never the window's own scope.
      const sessionServices = getRemoteWorkspaceSession(moved.remoteSessionId)?.services;
      assert.ok(sessionServices?.runnerHandoffService);
      assert.notEqual(sessionServices.runnerHandoffService, run1.windowScope.services.runnerHandoffService);
      // Root's bridge accepted the start for exactly the runner route and asked for a new task that sends at once.
      assert.equal(newTasks.length, 1);
      assert.equal(newTasks[0]!.source, "suggested-task");
      const createRequest = newTasks[0]!.request;
      assert.equal(createRequest.submitInitialPrompt, true);
      const newTaskTarget = resolveNewTaskTargetFromRequest(createRequest as never, () => null);
      assert.deepEqual(
        newTaskTarget && { workspacePath: newTaskTarget.workspacePath, workspaceIdentity: newTaskTarget.workspaceIdentity, remoteSessionId: newTaskTarget.remoteSessionId },
        { workspacePath: moved.workspacePath, workspaceIdentity: moved.workspaceIdentity, remoteSessionId: moved.remoteSessionId },
      );
      const start = { prompt: createRequest.initialPrompt ?? "" };
      assert.ok(start.prompt.length > 190_000 && start.prompt.length < 201_000, `first message length ${start.prompt.length}`);
      assert.ok(start.prompt.includes("[[FILLER-END]]"));

      // The copy: the uncommitted change arrived, `.env` and `.git` did not.
      assert.equal(await readFile(join(runnerFolder, "src", "app.ts"), "utf8"), "export const answer = 42; // uncommitted on the Mac\n");
      assert.equal(existsSync(join(runnerFolder, ".env")), false);
      assert.equal(existsSync(join(runnerFolder, ".git")), false);
      assert.deepEqual(await readdir(join(sshd.home, ".orvlet", "tmp", "runner-handoff")), [], "no staged archive stays behind");
      assert.match(start.prompt, /left out because they may contain secrets: \.env/u);
      assert.doesNotMatch(start.prompt, /local-secret-value/u);

      // ---- The window's new-task path in the runner workspace: the runner agent continues the task.
      const runnerAgent = run1.servicesFor(moved.remoteSessionId).orvletAgentService;
      const preferences = await attachAgent(runnerAgent, "row817-window-1");
      const runnerCreated = await command(runnerAgent, moved.workspacePath, "row817-window-1", "createSession", null, { workspaceId: moved.workspaceIdentity, config: { mode: "build" } });
      assert.equal(runnerCreated.status, "accepted", JSON.stringify(runnerCreated));
      const runnerSessionId = runnerCreated.result!.sessionId!;
      // The composer's send of the new task's first message (the new-task path's submitInitialPrompt).
      assert.equal((await command(runnerAgent, moved.workspacePath, "row817-window-1", "sendText", runnerSessionId, { text: start.prompt })).status, "accepted");
      await waitFor(async () => (hasAssistantText(await rowsOf(runnerAgent, moved.workspacePath, runnerSessionId), "[[RUNNER-ANSWER]]") ? true : undefined), "the runner turn").catch(async (error: unknown) => {
        const rows = await rowsOf(runnerAgent, moved.workspacePath, runnerSessionId).catch((reason: unknown) => String(reason));
        throw new Error(`${String(error)} turns=${JSON.stringify(model.turns.map((turn) => turn.kind))} rows=${JSON.stringify(rows).slice(0, 4000)}`);
      });
      preferences.dispose();

      const runnerTurn = model.turns.find((turn) => turn.kind === "runner");
      assert.ok(runnerTurn, "the runner agent asked the model");
      // The earlier conversation reached the runner's model, with the next step.
      assert.match(runnerTurn.body, /Plan the parser \[\[LOCAL-TURN\]\]/u);
      assert.match(runnerTurn.body, /\[\[FILLER-END\]\]/u, "the whole long conversation reached the runner's model");
      assert.match(runnerTurn.body, /Local plan: tokenize first, then parse\. \[\[LOCAL-ANSWER\]\]/u);
      assert.match(runnerTurn.body, /\[\[NEXT-STEP\]\]/u);
      assert.ok(runnerTurn.body.includes(runnerFolder), "the runner agent works in the runner folder");
      assert.ok(!runnerTurn.body.includes(project), "the runner agent never names the local project folder");
      // Its Read of `src/app.ts` (a relative path) read the copied uncommitted change on the runner.
      const afterTool = model.turns.find((turn) => turn.kind === "runner-after-tool");
      assert.ok(afterTool?.body.includes("answer = 42; // uncommitted on the Mac"), afterTool?.body.slice(-2000));
      // The runner kept its own provider configuration; nothing local was copied into its Orvlet folder.
      assert.equal(await readFile(join(sshd.home, ".orvlet", "v2", "provider_config.json"), "utf8"), runnerProviderConfig);
      assert.equal(existsSync(join(runnerFolder, ".orvlet")), false);

      // The source task is unchanged.
      const localAfter = (await local.readSession({ workspacePath: project, sessionId: localSessionId } as never)) as { messages: OrvletMessageWithParts[] };
      assert.equal(localAfter.messages.length, localBefore.messages.length);
      assert.equal((await git("status", "--porcelain")).stdout, statusBefore);

      // A local folder with the runner folder's path (the runner is this Mac) stays a separate workspace.
      run1.addLocalTab(runnerFolder);
      const settingsAfterRun1 = await run1.quit();
      runs.length = 0;
      const saved = JSON.parse(settingsAfterRun1) as AppSettings;
      assert.ok(saved.lastWorkspaceSession?.some((entry) => entry.kind === "remote" && entry.workspaceIdentity === moved.workspaceIdentity));
      assert.doesNotMatch(JSON.stringify(saved.lastWorkspaceSession), /confirmedHostKeys|SHA256:|"password":/u);

      // ---- Run 2: restart. The runner workspace comes back disconnected; Reconnect reattaches it.
      const run2 = startAppRun({ settingsJson: settingsAfterRun1, knownHostsStore, answerHostKey: () => false });
      runs.push(run2);
      run2.restore();
      const samePath = run2.workspaceTabs().filter((tab) => tab.workspacePath === runnerFolder);
      assert.equal(samePath.length, 2, "the runner workspace and the local folder of the same path are two workspaces");
      assert.ok(samePath.every((tab) => !tab.remoteSessionId), "a restart connects nothing");
      assert.deepEqual(run2.registry.getStats(), { connectionCount: 0, logicalSessionCount: 0 });
      await run2.reconnect(moved.workspaceIdentity);
      assert.deepEqual(run2.toasts, []);
      assert.equal(run2.prompts.length, 0, "the stored host key is reused without a prompt");
      const reattached = run2.tabFor(moved.workspaceIdentity);
      assert.ok(reattached?.remoteSessionId, "the runner tab reconnected");
      assert.equal(run2.workspaceTabs().find((tab) => tab.workspacePath === runnerFolder && !tab.workspaceIdentity)?.remoteSessionId, undefined, "the local tab was not merged or connected");
      assert.equal(run2.registry.getSession(reattached.remoteSessionId)?.workspaceIdentity, moved.workspaceIdentity);

      // The runner task is there with its history, and a new message continues it on the runner.
      const agent2 = run2.servicesFor(reattached.remoteSessionId).orvletAgentService;
      const preferences2 = await attachAgent(agent2, "row817-window-2");
      // The sidebar lists a remote workspace's tasks by its identity (the createSession workspaceId).
      const listed = JSON.stringify(await agent2.listSessions({ workspacePath: runnerFolder, workspaceIdentity: moved.workspaceIdentity } as never));
      assert.ok(listed.includes(runnerSessionId), `the runner workspace lists the moved task: ${listed.slice(0, 2000)}`);
      const history = await rowsOf(agent2, runnerFolder, runnerSessionId);
      assert.ok(history.some((row) => row.kind === "userInput" && (row.text ?? "").includes(MOVED_MARKER)), JSON.stringify(history).slice(0, 2000));
      assert.ok(hasAssistantText(history, "[[RUNNER-ANSWER]]"));
      assert.equal((await command(agent2, runnerFolder, "row817-window-2", "sendText", runnerSessionId, { text: "Continue with the next step [[AFTER-REATTACH]]" })).status, "accepted");
      await waitFor(async () => (hasAssistantText(await rowsOf(agent2, runnerFolder, runnerSessionId), "[[REATTACH-ANSWER]]") ? true : undefined), "the turn after reattaching");
      const reattachTurn = model.turns.find((turn) => turn.kind === "reattach");
      assert.ok(reattachTurn?.body.includes("Continuing on the runner. [[RUNNER-ANSWER]]"), "the continued turn carries the runner task's history");
      const rowsNow = () => rowsOf(agent2, runnerFolder, runnerSessionId);
      const countRows = (rows: Row[], kind: string, marker: string) => rows.filter((row) => row.kind === kind && (row.text ?? "").includes(marker)).length;
      const sessionStatus = async () =>
        ((await agent2.readSession({ workspacePath: runnerFolder, sessionId: runnerSessionId } as never)) as { session: { status?: string } }).session.status;
      const turnsOf = (kind: ModelTurnKind) => model.turns.filter((turn) => turn.kind === kind).length;
      const send = (text: string, extra: Record<string, unknown> = {}) => command(agent2, runnerFolder, "row817-window-2", "sendText", runnerSessionId, { text, ...extra });

      // ---- Steer: a message sent while the runner's turn runs is queued there and continues the
      // task after that turn, on the runner, with the turn's answer in its history.
      assert.equal((await send("Keep working while I think [[HOLD]]")).status, "accepted");
      await waitFor(() => (turnsOf("held") === 1 ? true : undefined), "the held runner turn");
      assert.equal(await sessionStatus(), "running");
      const steer = await send("Also check the tests [[STEER]]", { requestedDelivery: "queue" });
      assert.equal(steer.status, "accepted", JSON.stringify(steer));
      await sleep(1000);
      assert.equal(turnsOf("steer"), 0, "a queued message starts no turn while one runs");
      model.release();
      await waitFor(async () => (hasAssistantText(await rowsNow(), "[[STEER-ANSWER]]") ? true : undefined), "the steered turn");
      const steerTurn = model.turns.find((turn) => turn.kind === "steer");
      assert.ok(steerTurn?.body.includes("[[HELD-ANSWER]]"), "the steered turn follows the held turn's answer");
      assert.ok(steerTurn.body.includes(runnerFolder) && !steerTurn.body.includes(project), "the steered turn still runs in the runner folder");
      await waitFor(async () => ((await sessionStatus()) === "idle" ? true : undefined), "idle after the steer");

      // ---- Cancel: Stop ends the running turn on the runner. Its model request is aborted; nothing
      // is answered later and no request follows.
      assert.equal((await send("Start something long [[HOLD]]")).status, "accepted");
      await waitFor(() => (turnsOf("held") === 2 ? true : undefined), "the second held turn");
      const abortedBefore = model.aborted();
      const stopAck = await command(agent2, runnerFolder, "row817-window-2", "stop", runnerSessionId, {});
      assert.ok(["accepted", "noop", "duplicate"].includes(stopAck.status), JSON.stringify(stopAck));
      await waitFor(async () => ((await sessionStatus()) !== "running" ? true : undefined), "the stopped session");
      model.release();
      await sleep(2000);
      assert.equal(model.aborted(), abortedBefore + 1, "the runner aborted the held model request");
      assert.equal(countRows(await rowsNow(), "assistantText", "[[HELD-ANSWER]]"), 1, "the stopped turn produced no answer");
      assert.equal(turnsOf("held"), 2, "no request followed the stop");
      assert.equal(await sessionStatus(), "idle");

      // ---- Deduplicated events: the same command envelope sent twice (a retry after a lost ack)
      // is admitted once; the second send is acknowledged as a duplicate and runs nothing.
      const dupEnvelope = { commandId: randomUUID(), clientId: "row817-window-2", sessionId: runnerSessionId, type: "sendText", payload: { text: "Answer exactly once [[DUP]]" }, issuedAt: Date.now() };
      const first = (await agent2.sendConversationCommandV4({ workspacePath: runnerFolder, envelope: dupEnvelope as never })) as { status: string };
      assert.equal(first.status, "accepted", JSON.stringify(first));
      await waitFor(async () => (hasAssistantText(await rowsNow(), "[[DUP-ANSWER]]") ? true : undefined), "the single answer");
      const again = (await agent2.sendConversationCommandV4({ workspacePath: runnerFolder, envelope: dupEnvelope as never })) as { status: string };
      assert.equal(again.status, "duplicate", JSON.stringify(again));
      await sleep(2000);
      assert.equal(turnsOf("dup"), 1, "the duplicate envelope asked the model once");
      const afterDup = await rowsNow();
      assert.equal(countRows(afterDup, "userInput", "[[DUP]]"), 1);
      assert.equal(countRows(afterDup, "assistantText", "[[DUP-ANSWER]]"), 1);
      const rowCountRun2 = afterDup.length;
      preferences2.dispose();
      const settingsAfterRun2 = await run2.quit();
      runs.length = 0;
      // The runner's server ends with the window's connection: nothing of this Mac keeps running there.
      await waitFor(async () => ((await runnerServerProcesses(sshd.home)).length === 0 ? true : undefined), "the runner's server stops after quit", 30_000);

      // ---- Run 3: reattach again; the history comes back once (no replayed rows), then the runner
      // loses the task. The desktop shows the loss as the runner's own answer and fabricates nothing.
      const run3 = startAppRun({ settingsJson: settingsAfterRun2, knownHostsStore, answerHostKey: () => false });
      runs.push(run3);
      run3.restore();
      await run3.reconnect(moved.workspaceIdentity);
      assert.deepEqual(run3.toasts, []);
      const reattached3 = run3.tabFor(moved.workspaceIdentity);
      assert.ok(reattached3?.remoteSessionId, "the runner tab reconnected again");
      const agent3 = run3.servicesFor(reattached3.remoteSessionId).orvletAgentService;
      const preferences3 = await attachAgent(agent3, "row817-window-3");
      const history3 = await rowsOf(agent3, runnerFolder, runnerSessionId);
      assert.equal(history3.length, rowCountRun2, "reattaching replays no row");
      assert.equal(countRows(history3, "userInput", "[[DUP]]"), 1);
      assert.equal(countRows(history3, "assistantText", "[[STEER-ANSWER]]"), 1);
      const turnsBeforeExpiry = model.turns.length;
      preferences3.dispose();
      const settingsAfterRun3 = await run3.quit();
      runs.length = 0;
      await waitFor(async () => ((await runnerServerProcesses(sshd.home)).length === 0 ? true : undefined), "the runner's server stops after the third quit", 30_000);
      const expired = await expireRunnerSession(sshd.home, runnerSessionId);
      assert.ok(expired.length > 0, "the runner's session store named the task");
      assert.ok(expired.every((path) => path.startsWith(join(sshd.home, ".orvlet")) && !path.includes("/.orvlet/server/")), JSON.stringify(expired));

      const run4 = startAppRun({ settingsJson: settingsAfterRun3, knownHostsStore, answerHostKey: () => false });
      runs.push(run4);
      run4.restore();
      await run4.reconnect(moved.workspaceIdentity);
      assert.deepEqual(run4.toasts, [], "the workspace itself reconnects; only the task is gone");
      const reattached4 = run4.tabFor(moved.workspaceIdentity);
      assert.ok(reattached4?.remoteSessionId);
      const agent4 = run4.servicesFor(reattached4.remoteSessionId).orvletAgentService;
      const preferences4 = await attachAgent(agent4, "row817-window-4");
      const listed4 = JSON.stringify(await agent4.listSessions({ workspacePath: runnerFolder, workspaceIdentity: moved.workspaceIdentity } as never));
      assert.ok(!listed4.includes(runnerSessionId), `the expired task is not listed: ${listed4.slice(0, 1000)}`);
      await assert.rejects(rowsOf(agent4, runnerFolder, runnerSessionId), "the expired task has no rows to show");
      const expiredSend = await command(agent4, runnerFolder, "row817-window-4", "sendText", runnerSessionId, { text: "Continue anyway [[AFTER-REATTACH]]" });
      assert.notEqual(expiredSend.status, "accepted", JSON.stringify(expiredSend));
      await sleep(2000);
      assert.equal(model.turns.length, turnsBeforeExpiry, "nothing ran for the expired task");
      preferences4.dispose();
      const settingsAfterRun4 = await run4.quit();
      runs.length = 0;

      // ---- Run 5: the runner is unreachable. Reconnect reports the failure, connects nothing and
      // keeps the workspace disconnected; closing it removes the entry and nothing is retried.
      await sshd.pause();
      const run5 = startAppRun({ settingsJson: settingsAfterRun4, knownHostsStore, answerHostKey: () => false });
      runs.push(run5);
      run5.restore();
      await run5.reconnect(moved.workspaceIdentity);
      assert.equal(run5.toasts.length, 1, `one error toast: ${JSON.stringify(run5.toasts)}`);
      assert.doesNotMatch(run5.toasts[0]!, /SHA256:|password/u);
      assert.equal(run5.tabFor(moved.workspaceIdentity)?.remoteSessionId, undefined, "nothing connected");
      assert.deepEqual(run5.registry.getStats(), { connectionCount: 0, logicalSessionCount: 0 });
      const failedEntry = run5.remoteSessions().find((entry) => entry.workspaceIdentity === moved.workspaceIdentity);
      assert.equal(failedEntry?.lastConnectionStatus, "failed");
      assert.ok(failedEntry?.lastConnectionError?.trim(), "the entry keeps the runner's error");
      await sleep(3000);
      assert.deepEqual(run5.registry.getStats(), { connectionCount: 0, logicalSessionCount: 0 }, "no hidden retry");
      run5.forget(moved.workspaceIdentity);
      assert.equal(run5.tabFor(moved.workspaceIdentity), undefined);
      const settingsAfterRun5 = JSON.parse(await run5.quit()) as AppSettings;
      runs.length = 0;
      assert.ok(!JSON.stringify(settingsAfterRun5.lastWorkspaceSession ?? []).includes(moved.workspaceIdentity), "the runner workspace is forgotten");
      await sshd.resume();
      assert.equal((await runnerServerProcesses(sshd.home)).length, 0, "nothing of this Mac runs on the runner");
    } finally {
      for (const run of runs) await run.quit().catch(() => undefined);
      await localAgent?.disposeAllAndWait().catch(() => undefined);
      setDataBaseDir(null);
      await model.close();
      await sshd.stop();
      await rm(acp.home, { recursive: true, force: true }).catch(() => undefined);
    }
  });
});
