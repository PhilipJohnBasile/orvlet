// `orvlet acp`: the Agent Client Protocol server over stdio (specs/acp.md). Opens the provider
// registry (read-only) and one session store, then serves ACP until stdin closes.
import { createConfig, resolvePath } from "@orvlet/adapters/config";
import { createNodeLoggerFactory } from "@orvlet/adapters/logging";
import { SqliteSessionStore } from "@orvlet/adapters/storage";
import { createSessionId, MEMORY_TOOL_NAMES, type AutomationPort, type ModelSelection, type SessionId } from "@orvlet/contracts";
import { createNodeModelSelectionFacade } from "@orvlet/provider-node";
import type { AgentProfile } from "@orvlet/core";
import { createOrvletApp } from "../app/create-app.js";
import { listOrvletSkills } from "../skills.js";
import { loadOrvletAgentProfiles } from "../subagents.js";
import { assertNoInlineConflicts } from "./inline-config.js";
import {
  exportSessionSnapshot,
  importSessionSnapshot,
  parseSessionSnapshot,
} from "./session-snapshot.js";
import { createAlwaysInstructionsPort } from "../app/always-instructions-port.js";
import { listOrvletCustomCommands } from "../custom-commands.js";
import { BUILTIN_ORVLET_SLASH_COMMAND_HELP_ENTRIES } from "@orvlet/shared";
import { effectiveSettingsReport, isolatedMainAgentProfile } from "./isolation.js";
import { projectDenyReason, testToolCallAgainstPermissionRules } from "@orvlet/core";
import { getCliStorageRoot, projectIdFromDirectory } from "../app/paths.js";
import { handoffCheckpointDirectory } from "../app/handoff-checkpoint.js";
import { listCheckpointsOf, resumeFromHandoffCheckpoint } from "./handoff-checkpoint-resume.js";
import { startProcessProviderRegistryRuntime } from "../app/process-provider-registry-runtime.js";
import { getSessionDbPath } from "../app/session-store.js";
import { removeSessionFiles, resolveTemporarySessionStorageRoot } from "../orvlet-protocol/temporary-sessions.js";
import { taskScratchDirectory } from "@orvlet/shared/task-scratch-node";
import { rmdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { OrvletAppOptions } from "../app/types.js";
import {
  completeModelFlag,
  inlineAgentProfile,
  parseAcpModelFlag,
  readPredictiveRouting,
  readRoleDefaults,
} from "./entrypoint-support.js";

export { completeModelFlag, parseAcpModelFlag } from "./entrypoint-support.js";
import { AcpAgent, type AcpAppFactoryInput, type AcpCreatedApp } from "./agent.js";
import { resolveAcpSessionProfiles } from "./profiles.js";
import { AcpConnection } from "./connection.js";
import type { AcpApp } from "./session.js";
import { createAcpSettingsReader, resolveAcpSettingsPath } from "./settings.js";
import { createCommandSandboxPort, createFsSandboxPolicy } from "./client-protocol/command-sandbox-port.js";
import { serveListener, type AcpListenerFactory } from "./listener-host.js";

export { ACP_LISTEN_MAX_CONNECTIONS, ACP_LISTEN_MAX_IN_FLIGHT } from "./listener-host.js";
export type { AcpListenerFactory, AcpListenerHandle, AcpListenerHost } from "./listener-host.js";

export interface RunOrvletAcpAgentOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
  /** `provider/model`; the registry must know it. */
  model?: string;
  version?: string;
  lifecycle?: { readonly signal: AbortSignal; requestShutdown(error?: Error): void };
  /** Tests inject an app factory; production uses `createOrvletApp`. */
  createApp?: (options: OrvletAppOptions) => Promise<AcpApp>;
  /** Runner-owned automation store for each session's working directory, when enabled. */
  createAutomationPort?: (cwd: string) => AutomationPort;
  /**
   * Serve connections from a local socket instead of stdio (specs/client-protocol-extensions.md,
   * row 1816). The factory starts listening and hands each accepted connection to the host.
   */
  listener?: AcpListenerFactory;
}

/**
 * Set by the SDK when sessions live in a caller-supplied adapter (specs/sdk-session-storage.md):
 * the session database is a private scratch database, so on exit the agent removes the files it
 * kept beside it in Orvlet's data folder (model input/output records, per-session folders, profile
 * snapshots) for every session of that database, root and child alike.
 */
export const ACP_SESSION_FILES_ENV = "ORVLET_ACP_SESSION_FILES";

async function removeScratchSessionFiles(store: SqliteSessionStore, env: NodeJS.ProcessEnv): Promise<void> {
  const sessions = await store.listSessions({ includeArchived: true });
  if (sessions.length === 0) return;
  const cliStorageRoot = resolveTemporarySessionStorageRoot(env);
  await removeSessionFiles(cliStorageRoot, sessions.map((session) => String(session.id)));
  // A task's scratch folder (specs/task-scratch.md) goes only while empty: files the agent left
  // there are the user's work, not a session record.
  const scratchRoot = join(dirname(cliStorageRoot), "task-scratch", "v1");
  for (const session of sessions) {
    const workspaceKey = session.workspaceID?.trim() || session.directory;
    if (!workspaceKey) continue;
    await rmdir(taskScratchDirectory(scratchRoot, workspaceKey, String(session.id))).catch(() => undefined);
  }
}

export type AcpStartupFailureCode =
  | "provider_registry"
  | "model_not_configured"
  | "invalid_option"
  | "session_store";

/**
 * The structured line `orvlet acp` writes to standard error before a known startup failure exits
 * (specs/sdk-host-control.md, row 1785). No secrets: only the code and the error's message.
 */
export function startupFailureLine(code: AcpStartupFailureCode, error: unknown): string {
  const message = (error instanceof Error ? error.message : String(error)).replace(/\s+/gu, " ").slice(0, 500);
  return `${JSON.stringify({ orvlet: "startup_failure", terminalReason: "setup_failure", code, message })}\n`;
}

export async function runOrvletAcpAgent(options: RunOrvletAcpAgentOptions = {}): Promise<void> {
  const env = options.env ?? process.env;
  const stderr = options.stderr ?? process.stderr;
  const warn = (message: string) => stderr.write(`orvlet acp: ${message}\n`);
  const logger = createNodeLoggerFactory({ env })
    .createLogger("orvlet")
    .child({ module: "bootstrap.acp" });
  const startup = async <T>(code: AcpStartupFailureCode, body: () => Promise<T> | T): Promise<T> => {
    try {
      return await body();
    } catch (error) {
      stderr.write(startupFailureLine(code, error));
      throw error;
    }
  };
  const providerRuntime = await startup("provider_registry", () => startProcessProviderRegistryRuntime(env));
  let sessionStore: SqliteSessionStore | undefined;
  let agent: AcpAgent | undefined;
  const trackedAgents = new Set<AcpAgent>();
  try {
    const registry = providerRuntime.runtime.registryService;
    const selectionFacade = createNodeModelSelectionFacade(registry);
    let modelSelection: ModelSelection | undefined;
    if (options.model) {
      const requested = await startup("invalid_option", () => parseAcpModelFlag(options.model!));
      modelSelection = await startup("model_not_configured", () => completeModelFlag(requested, registry));
    }
    const modelRoleDefaults = await readRoleDefaults(providerRuntime.modelSelectionConfigRepository);
    const predictive = await readPredictiveRouting(providerRuntime.modelSelectionConfigRepository, env);
    const configResult = createConfig({ env });
    sessionStore = await startup("session_store", () =>
      SqliteSessionStore.openStartup({ dbPath: getSessionDbPath(configResult) }),
    );
    const store = sessionStore;
    const createApp = options.createApp ?? ((appOptions) => createOrvletApp(appOptions));
    const makeAgent = (connection: AcpConnection) => new AcpAgent({
      connection,
      version: options.version ?? "0.0.0",
      warn,
      readSettings: createAcpSettingsReader({
        filePath: resolveAcpSettingsPath(env),
        onInvalid: warn,
      }),
      readMcpConfiguration: async (workingDirectory) => {
        const config = createConfig({ env, workingDirectory }).config;
        return { servers: { ...config.mcp.servers }, enabled: config.features.mcp !== false };
      },
      checkInlineConfig: async (workingDirectory, inline) => {
        const skills = await listOrvletSkills({ env, workingDirectory }).catch(() => ({ skills: [] }));
        const discoveredSkillNames = new Set(
          skills.skills.flatMap((skill) => [skill.name, ...(skill.qualifiedName ? [skill.qualifiedName] : [])]),
        );
        const agents = inline.agents.length
          ? await loadOrvletAgentProfiles({
              storageRoot: resolvePath(createConfig({ env, workingDirectory }).config.storage.dir),
              workingDirectory,
            })
          : { profiles: [] };
        assertNoInlineConflicts(inline, {
          discoveredSkillNames,
          fileAgentNames: new Set(agents.profiles.map((profile) => profile.name)),
          isConfiguredModel: (model) => {
            try {
              completeModelFlag(parseAcpModelFlag(model), registry);
              return true;
            } catch {
              return false;
            }
          },
        });
      },
      checkMcpCall: async (workingDirectory, toolName, args) => {
        // The project's permission rules, as the settings inspector reads them (specs/mcp-server-mode.md).
        try {
          const ruleset = await store.getProjectPermission(projectIdFromDirectory(workingDirectory));
          const decision = testToolCallAgainstPermissionRules(toolName, args, ruleset);
          if (decision.behavior === "deny") return { behavior: "deny" as const, message: projectDenyReason(toolName, decision.rule) };
          return { behavior: decision.behavior === "allow" ? ("allow" as const) : ("ask" as const) };
        } catch {
          return { behavior: "ask" as const };
        }
      },
      readSessionMessages: (sessionId) => store.messages({ sessionID: sessionId as SessionId }),
      readEffectiveSettings: async (workingDirectory) =>
        effectiveSettingsReport(createConfig({ env, workingDirectory })),
      readWorkspaceCapabilities: async (workingDirectory) => {
        const custom = await listOrvletCustomCommands({ env, workingDirectory }).catch(() => ({ commands: [] as Array<{ name: string; description?: string }> }));
        const agents = await loadOrvletAgentProfiles({
          storageRoot: resolvePath(createConfig({ env, workingDirectory }).config.storage.dir),
          workingDirectory,
        }).catch(() => ({ profiles: [] as AgentProfile[] }));
        return {
          commands: [
            ...BUILTIN_ORVLET_SLASH_COMMAND_HELP_ENTRIES.map((entry) => ({
              name: entry.name,
              description: entry.summary,
              source: "builtin" as const,
            })),
            ...custom.commands.map((command) => ({
              name: command.name,
              description: command.description ?? "",
              source: "custom" as const,
            })),
          ],
          subagents: [
            { name: "general-purpose", description: "General-purpose subagent.", source: "built-in" },
            { name: "Explore", description: "Read-only search subagent.", source: "built-in" },
            ...agents.profiles.map((profile) => ({
              name: profile.name,
              description: profile.description,
              source: profile.source,
            })),
          ],
        };
      },
      clientProtocol: {
        env,
        store,
        sandbox: createCommandSandboxPort({ env }),
        fsSandboxPolicy: createFsSandboxPolicy({ env }),
        permissionRules: (workspaceRoot) => store.getProjectPermission(projectIdFromDirectory(workspaceRoot)),
      },
      exportSession: (sessionId, workingDirectory) =>
        exportSessionSnapshot(store, sessionId, workingDirectory),
      importSession: (workingDirectory, snapshot) =>
        importSessionSnapshot(
          store,
          parseSessionSnapshot(snapshot, workingDirectory),
          options.version ?? "0.0.0",
        ),
      listHandoffCheckpoints: (workingDirectory) =>
        listCheckpointsOf(handoffCheckpointsFolder(env, workingDirectory), workingDirectory),
      resumeHandoffCheckpoint: (workingDirectory, source, applyWorkspaceChanges) =>
        resumeFromHandoffCheckpoint({
          store,
          directory: handoffCheckpointsFolder(env, workingDirectory),
          cwd: workingDirectory,
          source,
          applyWorkspaceChanges,
          version: options.version ?? "0.0.0",
        }),
      getStoredSession: (sessionId) => store.getSession(sessionId as SessionId),
      listStoredSessions: (directory) =>
        store.listSessions({ directory, limit: 50, roots: true }),
      createApp: async (input: AcpAppFactoryInput): Promise<AcpCreatedApp> => {
        // A new session gets its id before the app so its profile snapshots can be kept under it.
        const sessionId = (input.sessionId ?? createSessionId()) as SessionId;
        const profiles = await resolveAcpSessionProfiles({
          env,
          sessionId: String(sessionId),
          resume: input.sessionId !== undefined,
          workingDirectory: input.workingDirectory,
          requested: input.profiles ?? {},
        });
        // An isolated session's tools and skills only narrow what the main-agent profile allows.
        const isolatedProfile = isolatedMainAgentProfile(profiles.mainAgentProfile, input.isolation);
        const app = await createApp({
          env,
          version: options.version,
          sessionStore: store,
          providerRegistry: registry,
          // Instructions applied every turn (specs/personalization.md), read on this machine.
          alwaysInstructionsPort: createAlwaysInstructionsPort({ env }),
          ...(providerRuntime.configuredDefaultModelSelection
            ? { configuredDefaultModelSelection: providerRuntime.configuredDefaultModelSelection }
            : {}),
          ...(modelRoleDefaults ? { modelRoleDefaults } : {}),
          ...(predictive.predictiveRouting
            ? { predictiveRouting: predictive.predictiveRouting }
            : {}),
          ...(predictive.predictiveOutcomeHistory
            ? { predictiveOutcomeHistory: predictive.predictiveOutcomeHistory }
            : {}),
          ...(predictive.predictiveOutcomeRecorder
            ? { predictiveOutcomeRecorder: predictive.predictiveOutcomeRecorder }
            : {}),
          ...(predictive.escalationClassifier ? { escalationClassifier: predictive.escalationClassifier } : {}),
          resolveEffectiveModelSelection: (selection) => {
            const view = selectionFacade.getView(undefined, undefined, { selection });
            return {
              effectiveSelection: view.effectiveSelection ?? null,
              selectionIssue: view.selectionIssue,
            };
          },
          permissionBroker: input.permissionBroker,
          ...(options.createAutomationPort && env.ORVLET_DISABLE_AUTOMATION_TOOLS !== "1"
            ? { automationPort: options.createAutomationPort(input.workingDirectory) }
            : {}),
          resume: input.sessionId !== undefined,
          sessionId,
          ...(isolatedProfile ? { mainAgentProfile: isolatedProfile } : {}),
          ...(input.isolation?.settingSources
            ? {
                skipUserConfig: !input.isolation.settingSources.includes("user"),
                skipProjectConfig: !input.isolation.settingSources.includes("project"),
              }
            : {}),
          ...(input.isolation?.mcp === "only-passed" ? { onlyRuntimeMcpServers: true } : {}),
          ...(input.sdkHooks?.length ? { sdkHooks: input.sdkHooks } : {}),
          // Plugin folders added to this session only by `_orvlet/plugins/reload`; never written to a file.
          ...(input.extraPluginDirs?.length
            ? { configOverrides: { plugins: { dirs: [...input.extraPluginDirs] } } }
            : {}),
          ...(input.inline?.skills.length ? { inlineSkills: input.inline.skills } : {}),
          runtimeConfig: {
            ...profiles.runtimeConfig,
            // Runs of the headless server's devices see the memory index but are offered no memory
            // tools (specs/memory-review-corrections.md, "Shared access"; specs/headless-server.md).
            ...(env.ORVLET_DISABLE_MEMORY_TOOLS === "1" ? { toolDisallowlist: [...MEMORY_TOOL_NAMES] } : {}),
            ...(input.inline?.agents.length
              ? {
                  subagents: {
                    profiles: input.inline.agents.map((agent) => inlineAgentProfile(agent, registry)),
                  },
                }
              : {}),
            mode: "build",
            ...(input.deferToolDecisions ? { deferToolDecisions: true } : {}),
            modelStreaming: "on",
            titleGeneration: {},
            workingDirectory: input.workingDirectory,
            ...(modelSelection && input.sessionId === undefined ? { modelSelection } : {}),
            ...(input.mcpServers
              ? { mcp: { enabled: true, servers: input.mcpServers } }
              : {}),
          },
        });
        return Object.assign(app, { startsInPlan: profiles.mainAgentProfile?.planOnStart === true });
      },
    });
    if (options.listener) {
      await serveListener({
        listener: options.listener,
        env,
        warn,
        logger,
        makeAgent,
        ...(options.lifecycle ? { signal: options.lifecycle.signal } : {}),
        track: (value) => {
          trackedAgents.add(value);
        },
        untrack: (value) => {
          trackedAgents.delete(value);
        },
      });
    } else {
      const connection = new AcpConnection(
        options.input ?? process.stdin,
        options.output ?? process.stdout,
        { warn: (message, context) => logger.warn(message, context) },
      );
      agent = makeAgent(connection);
      connection.start(agent);
      // A shutdown request stops accepting work, lets the sessions end their turns (their responses are
      // still written), and only then closes the connection (specs/sdk-host-control.md, row 1785).
      const onAbort = () => {
        agent?.beginShutdown();
        void (agent?.closeAll() ?? Promise.resolve()).catch(() => undefined).finally(() => connection.close());
      };
      options.lifecycle?.signal.addEventListener("abort", onAbort, { once: true });
      if (options.lifecycle?.signal.aborted) onAbort();
      await connection.waitForClose();
      options.lifecycle?.signal.removeEventListener("abort", onAbort);
    }
  } finally {
    await Promise.allSettled([...trackedAgents].map((tracked) => tracked.closeAll()));
    options.lifecycle?.requestShutdown();
    await agent?.closeAll().catch(() => undefined);
    if (sessionStore && env[ACP_SESSION_FILES_ENV] === "remove-on-exit") {
      await removeScratchSessionFiles(sessionStore, env).catch((error: unknown) =>
        warn(`could not remove the session files of the scratch session database: ${String(error)}`),
      );
    }
    sessionStore?.close();
    providerRuntime.dispose();
  }
}


/** The folder the app writes this workspace's handoff checkpoints to (the same storage root the app resolves). */
function handoffCheckpointsFolder(env: NodeJS.ProcessEnv, workingDirectory: string): string {
  return handoffCheckpointDirectory(getCliStorageRoot(resolvePath(createConfig({ env, workingDirectory }).config.storage.dir)));
}
