import { openCodeTaskTargetSchema, type OpenCodeTaskTransport } from "@orvlet/shared/opencode-server";
// Binds a task to an external ACP agent (specs/external-agents.md, "Binding and persistence").
// The agent id is resolved to a command on this machine only; a command never comes over the
// protocol. A resumed task restores its binding from the `external_agent` session entry.
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import {
  EXTERNAL_AGENT_SESSION_ENTRY_TYPE,
  type ExternalAgentBindingData,
  type ExternalAgentPort,
  type SessionId,
  type SessionStorePort,
} from "@orvlet/contracts";
import { ProjectFoldersStore } from "@orvlet/adapters/sandbox";
import {
  AcpExternalAgent,
  OpenCodeExternalAgent,
  AguiExternalAgent,
  claudeStreamDriver,
  codexAppServerDriver,
  cursorLocalDriver,
  ExternalAgentError,
  museMspDriver,
  piRpcDriver,
  NativeExternalAgent,
  type NativeProtocolDriver,
  keptAgentTransport,
  type ExternalAgentLogger,
} from "@orvlet/adapters/external-agent";
import { CURSOR_AGENT_ID } from "@orvlet/shared/cursor-local";
import { resolveKeptAgentOptions } from "./external-agent-keeping.js";
import { agentThreadHome } from "@orvlet/shared/external-agent-accounts";
import { getCapturedAgentSecret } from "@orvlet/shared/runtime-env";
import { createExternalAgentTerminalSandbox } from "./external-agent-terminal-sandbox.js";
import { prepareShadowHome } from "@orvlet/shared/external-agent-accounts-node";
import {
  buildExternalAgentEnv,
  externalAgentMcpToolsFor,
  type ExternalAgentCatalogEntry,
  type ExternalAgentProtocol,
} from "@orvlet/shared/external-agents";
import {
  loadExternalAgentCatalog,
  readOpenCodeServerUrl,
  readExternalAgentMcpTools,
  readExternalAgentClientTerminals,
  readExternalAgentModeApprovals,
  resolveExternalAgentCommand,
  type ExternalAgentLookupEnv,
} from "@orvlet/shared/external-agents-node";
import { buildExternalAgentMcpServer, buildHandoffTranscriptMcpServer } from "./external-agent-mcp-server.js";
import {
  isExternalAgentAllowed,
  MANAGED_REQUIREMENT_BLOCKED_MESSAGE,
  type ManagedRequirements,
} from "@orvlet/shared/managed-requirements";
import { loadManagedRequirements } from "@orvlet/shared/managed-requirements-node";
import type { WorkflowWorktreePort } from "./types.js";

/** Refuses an agent the administrator does not allow, by name; the task's history is untouched. */
async function assertAgentAllowed(
  env: NodeJS.ProcessEnv,
  agentId: string,
  title: string,
): Promise<ManagedRequirements | null> {
  const { requirements } = await loadManagedRequirements({ env });
  if (!isExternalAgentAllowed(requirements, agentId)) {
    throw new ExternalAgentError("agent_error", `${title}: ${MANAGED_REQUIREMENT_BLOCKED_MESSAGE}`);
  }
  return requirements;
}

export interface ExternalAgentRequest {
  executionRole?: "text-only" | "read-only";
  agentId: string;
  useWorktree: boolean;
  /** Bind the new task to this native session of the agent (row 3101: imported from the agent's own session list). */
  nativeSessionId?: string;
}

export interface ResolveExternalAgentInput {
  request?: ExternalAgentRequest;
  /** Bind the new port to this agent's own earlier session (row 3227: returning to an AI used before). */
  resumeSession?: { nativeId: string; cwd?: string };
  openCodeTaskTransport?: OpenCodeTaskTransport;
  resume: boolean;
  sessionId: SessionId;
  sessionStore: SessionStorePort;
  workspacePath: string;
  /** Keys a kept agent with the path (specs/external-agents.md); a remote task has one. */
  workspaceIdentity?: string;
  env: NodeJS.ProcessEnv;
  worktreePort?: WorkflowWorktreePort;
  clientVersion: string;
  logger?: ExternalAgentLogger;
}

async function findEntry(
  agentId: string,
  env: ExternalAgentLookupEnv,
  logger?: ExternalAgentLogger,
): Promise<ExternalAgentCatalogEntry | undefined> {
  const snapshot = await loadExternalAgentCatalog(env);
  if (snapshot.configError) logger?.warn("External agents file is invalid", { path: snapshot.configPath });
  return snapshot.catalog.find((entry) => entry.id === agentId);
}

export function parseExternalAgentBinding(data: unknown): ExternalAgentBindingData | undefined {
  if (typeof data !== "object" || data === null) return undefined;
  const record = data as Record<string, unknown>;
  if (record.version !== 1 || typeof record.agentId !== "string" || typeof record.title !== "string") {
    return undefined;
  }
  if (record.executionRole !== undefined && record.executionRole !== "text-only" && record.executionRole !== "read-only") {
    throw new ExternalAgentError("protocol", "The saved external-agent role is invalid.");
  }
  const worktree = record.worktree as Record<string, unknown> | undefined;
  const validWorktree =
    worktree &&
    typeof worktree.path === "string" &&
    typeof worktree.branch === "string" &&
    typeof worktree.baseCommit === "string"
      ? { path: worktree.path, branch: worktree.branch, baseCommit: worktree.baseCommit }
      : undefined;
  const rawOptions = record.selectedOptions;
  const selectedOptions =
    typeof rawOptions === "object" && rawOptions !== null && !Array.isArray(rawOptions)
      ? Object.fromEntries(Object.entries(rawOptions).filter((entry): entry is [string, string] => typeof entry[1] === "string"))
      : undefined;
  return {
    version: 1,
    agentId: record.agentId,
    title: record.title,
    useWorktree: record.useWorktree === true,
    ...(record.executionRole === "text-only" || record.executionRole === "read-only"
      ? { executionRole: record.executionRole }
      : {}),
    ...(typeof record.integration === "string" && record.integration ? { integration: record.integration } : {}),
    ...(typeof record.accountHome === "string" ? { accountHome: record.accountHome } : {}),
    ...(typeof record.acpSessionId === "string" && record.acpSessionId ? { acpSessionId: record.acpSessionId } : {}),
    ...(typeof record.openCodeServerUrl === "string" ? { openCodeServerUrl: record.openCodeServerUrl } : {}),
    ...(record.openCodeTarget ? { openCodeTarget: openCodeTaskTargetSchema.parse(record.openCodeTarget) } : {}),
    ...(typeof record.aguiThreadId === "string" && record.aguiThreadId ? { aguiThreadId: record.aguiThreadId } : {}),
    ...(typeof record.cwd === "string" ? { cwd: record.cwd } : {}),
    ...(selectedOptions ? { selectedOptions } : {}),
    ...(record.idleCompactionMode === "when-you-return" ||
    record.idleCompactionMode === "before-cache-expires" ||
    record.idleCompactionMode === "never"
      ? { idleCompactionMode: record.idleCompactionMode }
      : {}),
    ...(typeof record.lastPromptAt === "number" && Number.isFinite(record.lastPromptAt)
      ? { lastPromptAt: record.lastPromptAt }
      : {}),
    ...(typeof record.lastTurnEndedAt === "number" && Number.isFinite(record.lastTurnEndedAt)
      ? { lastTurnEndedAt: record.lastTurnEndedAt }
      : {}),
    ...(typeof record.compactionHandledForPromptAt === "number" &&
    Number.isFinite(record.compactionHandledForPromptAt)
      ? { compactionHandledForPromptAt: record.compactionHandledForPromptAt }
      : {}),
    ...(validWorktree ? { worktree: validWorktree } : {}),
  };
}

async function readStoredBinding(
  sessionStore: SessionStorePort,
  sessionId: SessionId,
): Promise<ExternalAgentBindingData | undefined> {
  if (!sessionStore.sessionEntries) return undefined;
  const entries = await sessionStore.sessionEntries({ sessionID: sessionId, type: EXTERNAL_AGENT_SESSION_ENTRY_TYPE });
  const latest = entries.reduce<(typeof entries)[number] | undefined>(
    (current, entry) => (!current || entry.time.updated >= current.time.updated ? entry : current),
    undefined,
  );
  const binding = latest ? parseExternalAgentBinding(latest.data) : undefined;
  // A task switched back to Orvlet keeps an inactive entry (specs/external-agents.md).
  return binding && (latest?.data as { active?: unknown } | undefined)?.active !== false ? binding : undefined;
}

async function directoryExists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

/** Adapters for agents reached through their own protocol; ACP agents are the default path. */
const NATIVE_DRIVERS: Partial<Record<ExternalAgentProtocol, NativeProtocolDriver>> = {
  "codex-app-server": codexAppServerDriver,
  "claude-stream-json": claudeStreamDriver,
  "cursor-local": cursorLocalDriver,
  "muse-msp": museMspDriver,
  "pi-rpc": piRpcDriver,
};

/** The external agent of this task, or undefined for an Orvlet task. */
export async function resolveExternalAgentForApp(
  input: ResolveExternalAgentInput,
): Promise<ExternalAgentPort | undefined> {
  const env = input.env as ExternalAgentLookupEnv;
  let binding: ExternalAgentBindingData | undefined;
  if (input.request) {
    const entry = await findEntry(input.request.agentId, env, input.logger);
    if (!entry) {
      throw new ExternalAgentError("unknown_agent", `There is no agent named ${input.request.agentId} on this computer.`);
    }
    await assertAgentAllowed(input.env, entry.id, entry.title);
    if (entry.disabled) throw new ExternalAgentError("agent_error", `${entry.title} is turned off in Settings → Coding agents.`);
    const existingServer = entry.id === "opencode" ? await readOpenCodeServerUrl(env) : undefined;
    const resolved = !existingServer && entry.endpoint === undefined ? await resolveExternalAgentCommand(entry, env) : null;
    if (!existingServer && entry.endpoint === undefined && !resolved) {
      throw new ExternalAgentError(
        "not_installed",
        `${entry.title} is not installed on this computer. ${entry.installHint}`,
      );
    }
    // An endpoint agent runs where it was started: a worktree is never offered (specs/ag-ui-agents.md).
    if (input.request.executionRole && input.request.nativeSessionId) {
      throw new ExternalAgentError("protocol", `A ${input.request.executionRole} task cannot import an existing native session.`);
    }
    const resumeSession = input.resumeSession ?? (input.request?.nativeSessionId ? { nativeId: input.request.nativeSessionId } : undefined);
    binding = {
      version: 1,
      ...(input.request.executionRole ? { executionRole: input.request.executionRole } : {}),
      agentId: entry.id,
      title: entry.title,
      ...(resumeSession && entry.endpoint === undefined && !existingServer
        ? { acpSessionId: resumeSession.nativeId, ...(resumeSession.cwd ? { cwd: resumeSession.cwd } : {}) }
        : {}),
      ...(existingServer ? { openCodeServerUrl: existingServer } : {}),
      useWorktree: entry.endpoint === undefined && input.request.useWorktree,
      ...(entry.integration ? { integration: entry.integration } : {}),
      ...(entry.accountEnv?.length ? { accountHome: agentThreadHome(entry, env.HOME) } : {}),
      ...(resolved?.protocol === "claude-stream-json"
        ? {
            idleCompactionMode: entry.compactionSettings?.idleCompactionMode ?? "when-you-return",
            ...(entry.compactionSettings?.autoCompactAfter
              ? { selectedOptions: { autoCompactAfter: String(entry.compactionSettings.autoCompactAfter) } }
              : {}),
          }
        : {}),
    };
  } else if (input.resume) {
    binding = await readStoredBinding(input.sessionStore, input.sessionId);
  }
  if (!binding) return undefined;
  if (binding.executionRole && (binding.openCodeTarget || binding.openCodeServerUrl || binding.aguiThreadId)) {
    throw new ExternalAgentError("protocol", `This endpoint cannot enforce a ${binding.executionRole} role.`);
  }
  const existingServer = (binding.integration ?? binding.agentId) === "opencode" ? await readOpenCodeServerUrl(env) : undefined;
  if (binding.openCodeTarget || binding.openCodeServerUrl) {
    await assertAgentAllowed(input.env, binding.integration ?? binding.agentId, binding.title);
    const configuredEntry = await findEntry(binding.agentId, env, input.logger);
    if (configuredEntry?.disabled) throw new Error(`${binding.title} is turned off in Settings → Coding agents.`);
    if (!input.openCodeTaskTransport) throw new Error("Existing OpenCode server tasks require the owning Host transport.");
    if (existingServer !== (binding.openCodeTarget?.url ?? binding.openCodeServerUrl)) throw new Error("The saved OpenCode server changed. Restore the original server to resume this task.");
    return new OpenCodeExternalAgent({ binding, workspacePath: input.workspacePath, transport: input.openCodeTaskTransport });
  }
  const { title, agentId, accountHome: recordedHome } = binding;
  const recordedIntegration = binding.integration ?? agentId;
  const assertCurrentHome = (entry: ExternalAgentCatalogEntry | undefined) => {
    if (recordedHome === undefined) return;
    if (!entry || (entry.integration ?? entry.id) !== recordedIntegration || agentThreadHome(entry, env.HOME) !== recordedHome) {
      throw new ExternalAgentError("agent_error", "Restore the original agent and configuration folder to resume this task.");
    }
  };
  const worktreePort = input.worktreePort;
  const worktreeOption = worktreePort
    ? {
        createWorktree: async (signal: AbortSignal) => {
          const created = await worktreePort.createWorktree({
            sessionId: input.sessionId,
            label: `${title} task`,
            abortSignal: signal,
          });
          return { path: created.worktreePath, branch: created.branch, baseCommit: created.baseCommit };
        },
      }
    : {};
  // An AG-UI entry is an endpoint on this computer, not a command (specs/ag-ui-agents.md).
  // Row 3100: only an ACP agent whose per-agent switch is on gets the scoped Orvlet MCP server.
  const mcpServer = buildExternalAgentMcpServer({
    title,
    tools: externalAgentMcpToolsFor(await readExternalAgentMcpTools(env), agentId),
    env,
  });
  const mcpServers = mcpServer ? { mcpServers: [mcpServer] } : {};
  const aguiEntry = await findEntry(agentId, env, input.logger);
  assertCurrentHome(aguiEntry);
  if (binding.executionRole && aguiEntry?.endpoint !== undefined) {
    throw new ExternalAgentError("protocol", `This endpoint cannot enforce a ${binding.executionRole} role.`);
  }
  if (aguiEntry?.endpoint !== undefined) {
    return new AguiExternalAgent({
      binding,
      workspacePath: input.workspacePath,
      endpoint: aguiEntry.endpoint,
      ...(input.logger ? { logger: input.logger } : {}),
    });
  }
  // The protocol comes from the command that is installed, never from the agent id.
  const protocolResolved = aguiEntry ? await resolveExternalAgentCommand(aguiEntry, env) : null;
  const protocol: ExternalAgentProtocol = protocolResolved?.protocol ?? "acp";
  if (protocol === "claude-stream-json" && !binding.idleCompactionMode) {
    binding.idleCompactionMode = aguiEntry?.compactionSettings?.idleCompactionMode ?? "when-you-return";
  }
  if (binding.executionRole === "text-only" && (protocol !== "pi-rpc")) {
    throw new ExternalAgentError("protocol", "This agent cannot start a fresh enforced text-only participant.");
  }
  if (binding.executionRole === "read-only" && protocol !== "cursor-local") {
    throw new ExternalAgentError("protocol", "This agent cannot start an enforced read-only task.");
  }
  const nativeDriver = NATIVE_DRIVERS[protocol];
  // Row 3098: read at every request, so Settings changes apply to a running task. Off unless opted in.
  const followsPermissionMode = async () => (await readExternalAgentModeApprovals(env))[agentId] === true;
  if (nativeDriver) {
    return Object.assign(new NativeExternalAgent({
      binding,
      workspacePath: input.workspacePath,
      driver: nativeDriver,
      resolveLaunch: () => resolveLaunch(),
      ...worktreeOption,
      directoryExists,
      clientVersion: input.clientVersion,
      ...(input.logger ? { logger: input.logger } : {}),
    }), { followsPermissionMode });
  }
  // Row 3099: opted-in agents are told they may run commands through Orvlet; each command still asks, runs in the task folder with a
  // scrubbed environment and ends with the prompt. Read once per task start, so a change applies to the next task.
  const terminalBase = Object.fromEntries(["PATH", "HOME", "USER", "LANG", "TERM", "SHELL", "TMPDIR"].flatMap((name) => (typeof env[name] === "string" ? [[name, env[name] as string]] : [])));
  const clientTerminals = (await readExternalAgentClientTerminals(env))[agentId] === true;
  // Row 3455: forward user-owned additional project folders (read-only by default, exact workspace
  // identity) only for non-worktree tasks; single-checkout worktrees start without unrequested folders.
  const workspaceIdentity = input.workspaceIdentity?.trim();
  const projectFoldersState = binding.useWorktree || Boolean(binding.worktree)
    ? undefined
    : await new ProjectFoldersStore({
        homeDir: input.env.HOME?.trim() || input.env.USERPROFILE?.trim() || homedir(),
      })
        .resolve({
          workspaceRoot: input.workspacePath,
          ...(workspaceIdentity ? { workspaceIdentity } : {}),
        })
        .catch(() => undefined);
  const additionalDirectories =
    projectFoldersState && !projectFoldersState.settingsError && projectFoldersState.folders.length > 0
      ? projectFoldersState.folders.map((folder) => ({
          path: folder,
          readOnly: true,
          ...(workspaceIdentity ? { workspaceIdentity } : {}),
        }))
      : undefined;
  return Object.assign(new AcpExternalAgent({
    binding,
    workspacePath: input.workspacePath,
    ...(workspaceIdentity ? { workspaceIdentity } : {}),
    ...(clientTerminals ? { terminal: { cwd: input.workspacePath, baseEnv: terminalBase, sandbox: createExternalAgentTerminalSandbox(input.env, input.workspacePath) } } : {}),
    resolveLaunch: () => resolveLaunch(),
    ...worktreeOption,
    directoryExists,
    clientVersion: input.clientVersion,
    ...mcpServers,
    ...(additionalDirectories ? { additionalDirectories } : {}),
    handoffReaderServer: (snapshotFile: string, label: string) => buildHandoffTranscriptMcpServer({ snapshotFile, title: label, env }),
    ...(input.logger ? { logger: input.logger } : {}),
  }), { followsPermissionMode });

  function sensitiveValuesOf(entry: { sensitiveEnv?: readonly string[] }): Record<string, string> {
    const values: Record<string, string> = {};
    for (const name of entry.sensitiveEnv ?? []) {
      const value = getCapturedAgentSecret(agentId, name);
      if (value !== undefined) values[name] = value;
    }
    if (agentId === CURSOR_AGENT_ID) {
      const cursorApiKey = getCapturedAgentSecret(CURSOR_AGENT_ID, "CURSOR_API_KEY");
      if (cursorApiKey !== undefined) values.CURSOR_API_KEY = cursorApiKey;
    }
    return values;
  }

  async function resolveLaunch() {
    const entry = await findEntry(agentId, env, input.logger);
    if (!entry) {
      throw new ExternalAgentError(
        "unknown_agent",
        `${title} is no longer configured on this computer. Add it again in Settings → Coding agents.`,
      );
    }
    // Re-read at launch because Settings may have changed since this port was constructed.
    assertCurrentHome(entry);
    const requirements = await assertAgentAllowed(input.env, agentId, entry.title);
    if (entry.disabled) throw new ExternalAgentError("agent_error", `${entry.title} is turned off in Settings → Coding agents.`);
    const pin = requirements?.agentPins?.[agentId];
    const resolved = await resolveExternalAgentCommand(entry, env);
    if (!resolved && !pin?.command) {
      throw new ExternalAgentError("not_installed", `${entry.title} is not installed on this computer. ${entry.installHint}`);
    }
    const selected = buildExternalAgentEnv(input.env, entry.env, entry.environment);
    const launchEnv = { ...selected, ...entry.envValues, ...sensitiveValuesOf(entry), ...pin?.env };
    if (entry.integration && entry.accountEnv?.length &&
        [...entry.accountEnv, "HOME"].some((name) => launchEnv[name] !== selected[name])) {
      throw new ExternalAgentError("agent_error", "The launch environment conflicts with this instance's configuration folder.");
    }
    // Kept after quit when the user turned it on (specs/external-agents.md); read at every start.
    // Only ACP agents are kept: a native-protocol agent runs as the task's own child process.
    const kept =
      resolved?.protocol === "acp"
        ? await resolveKeptAgentOptions({
            env: input.env,
            workspaceKey: input.workspaceIdentity?.trim() || input.workspacePath,
            taskId: String(input.sessionId),
            agentId,
            configuredEnvNames: [...entry.env, ...Object.keys(entry.environment ?? {})],
          })
        : undefined;
    // A Codex instance with a shadow home links the shared home's files into it before the tool starts.
    if (entry.sharedHome && entry.environment?.CODEX_HOME) {
      await prepareShadowHome(entry.sharedHome, entry.environment.CODEX_HOME, env.HOME);
    }
    // Only the Codex tool itself takes this override; an ACP adapter keeps Codex's default (a file) as it is.
    const shadowArgs = entry.sharedHome && resolved?.protocol === "codex-app-server" ? ["-c", 'cli_auth_credentials_store="file"'] : [];
    return {
      command: pin?.command ?? resolved!.executablePath,
      args: pin?.command ? (pin.args ?? []) : [...resolved!.args, ...shadowArgs],
      // Row 3104: sensitive values the Host supplied, handed only to this agent's process.
      env: { ...launchEnv,
        ORVLET_INVOKING_TASK_ID: String(input.sessionId),
        ORVLET_INVOKING_WORKSPACE_ID: input.workspaceIdentity?.trim() || input.workspacePath,
      },
      installHint: entry.installHint,
      ...(kept ? { transport: keptAgentTransport(kept) } : {}),
    };
  }
}
