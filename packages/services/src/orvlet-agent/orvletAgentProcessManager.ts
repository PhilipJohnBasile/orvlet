import type { WorktreeParkingUseAdmission, WorktreeParkingUsePermit } from "@orvlet/shared";
import { exemptSpawnFromOfflineWrap } from "@orvlet/shared/offline-guard";
import { resolveOrvletAgentSpawnCwd } from "#src/orvlet-agent/orvletAgentSpawnCwd.js";
import {
  ORVLET_AGENT_RUNTIME_START_BLOCKED_CODE,
  type OrvletAgentRuntimeStartBlock,
  type OrvletAgentStorageStartupSnapshot,
} from "#src/orvlet-agent/orvletAgent.js";
/* eslint-disable max-lines -- orvletAgentProcessManager concentrates maintenance of agent subprocess startup, reuse, timeout reclamation, and runtime identity; splitting it would stretch process lifecycle state synchronization. */
import { spawn } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { Emitter } from "@orvlet/rpc";
import {
  parseOrvletProcessDiagnostic,
  ORVLET_AGENT_LIFECYCLE_LOG_MARKER,
  ORVLET_PROCESS_DIAGNOSTIC_NAME_MAX_CHARS,
  ORVLET_PROCESS_DIAGNOSTIC_MESSAGE_MAX_CHARS,
  ORVLET_PROCESS_DIAGNOSTIC_STACK_MAX_CHARS,
} from "@orvlet/shared/process-diagnostic";
import {
  ORVLET_AGENT_RUNTIME,
  ORVLET_AGENT_PROVIDER,
  ORVLET_RUNTIME_ENV_KEY,
  resolveWorkspaceKey,
  resolveOrvletRuntimeEnv,
  sanitizeOrvletRuntimeEnv,
} from "@orvlet/shared";
import {
  findOrvletAgentRuntimeBinary,
  findOrvletAgentRuntimeNodeBundle,
} from "../runtime-tools/providerRuntimeResolver.js";
import {
  allowsWorkingDirectoryDiscovery,
  isEffectiveDevelopmentNodeEnv,
} from "#src/runtime-tools/nodeEnv.js";
import { createServiceLogger } from "#src/logger/serviceLogger.js";
import { OrvletProtocolClient } from "./orvletProtocolClient.js";
import { OrvletStdioTransport } from "./orvletStdioTransport.js";
import { readOrvletStdioTapDevState } from "./orvletStdioTapDevConfig.js";
import type { OrvletAgentPresentationSurface } from "./orvletAgentPresentationSurface.js";
import { shouldSpawnInDetachedProcessGroup } from "../process/processTreeTerminator.js";
import {
  attachParentDeathWatchdog,
  withParentDeathWatchdogStdio,
  wrapWithParentDeathWatchdog,
} from "@orvlet/shared/parent-death-watchdog";
import {
  RestartBackoff,
  waitForRestartDelay,
  type RestartBackoffOptions,
} from "@orvlet/shared/restart-backoff";
import type { RuntimeProcessLifecycleReporter } from "../process/runtimeProcessLifecycle.js";
import { buildAgentWorkspaceIdentityEnv } from "../runtime-tools/agentProxyEnv.js";
import { getOrvletDataRootDir } from "../paths.js";
import { buildAgentCompileCacheEnv } from "./agentCompileCacheEnv.js";
import {
  findCheckoutRoot,
  findUpwardWithinCheckout,
  ORVLET_AGENT_BUILD_COMMAND,
} from "../runtime-tools/checkoutRoot.js";

export interface OrvletAgentCommand {
  /** Storage-preparation entry for this CLI bundle; remote and custom commands do not infer capabilities. */
  storagePreparationEntry?: string;
  /** Whether this command supports the agent start notification before storage migration; older custom commands keep the original protocol. */
  supportsStorageStartup?: boolean;
  command: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
}

export interface OrvletAgentCommandResolverContext {
  presentationSurface?: OrvletAgentPresentationSurface;
  workspacePath: string;
  workspaceIdentity?: string;
  workspaceKey: string;
  /**
   * Whether the agent may be found relative to `process.cwd()` (the source checkout's
   * `apps/orvlet-cli/packages/cli/dist/orvlet.cjs` found by searching upward, or a working-directory
   * `bundled-agents`). Defaults to a development runtime (`ORVLET_RUNTIME_ENV=development`); a packaged app
   * uses only its own bundled agent and the explicit `ORVLET_AGENT_SERVER_COMMAND` / `ORVLET_AGENT_BINARY_PATH`
   * overrides (specs/standalone-desktop.md, "Agent and helper discovery"). Electron Main, whose environment
   * does not carry ORVLET_RUNTIME_ENV, passes `!app.isPackaged`.
   */
  workingDirectoryDiscovery?: boolean;
}

export type OrvletAgentCommandResolver = (
  context: OrvletAgentCommandResolverContext,
) => Promise<OrvletAgentCommand | null> | OrvletAgentCommand | null;

export type OrvletAgentPresentationSurfaceOption =
  | OrvletAgentPresentationSurface
  | (() => OrvletAgentPresentationSurface | undefined);

export interface OrvletAgentProcessManagerOptions {
  parkingAdmission?: WorktreeParkingUseAdmission;
  commandResolver?: OrvletAgentCommandResolver;
  presentationSurface?: OrvletAgentPresentationSurfaceOption;
  requestTimeoutMs?: number;
  processLifecycleReporter?: RuntimeProcessLifecycleReporter;
  /**
   * Process lane. Different lanes in the same workspace are managed by independent manager
   * instances; the lane is written into runtimeIdentity so spawn/exit logs are easy to
   * distinguish. Without a lane, it is the main lane and no label is added.
   */
  lane?: string;
  /**
   * Idle recycling timeout: if no request is in flight on the connection for longer than this,
   * recycle the whole process tree; the next getClient call transparently restarts it. Used only
   * by the control-side lane for mcp-status "in process / on demand" MCP child processes;
   * chat/plugin resource starvation is not recycled.
   */
  idleTimeoutMs?: number;
  /**
   * Fallback cwd, used only when the default process cwd equals the target workspace.
   * The workspacePath/workspaceKey themselves do not change the cwd.
   */
  spawnFallbackCwd?: string;
  /**
   * Additional environment variables resolved before each agent subprocess spawn (applied
   * after process.env; workspace variables are applied first). Used to configure subprocesses,
   * such as the settings-page agent; read at spawn time, so the next start takes effect.
   *
   * context is this spawn's workspace identity triple (workspacePath/workspaceIdentity/workspaceKey).
   */
  resolveSpawnEnv?: (context: {
    workspacePath: string;
    workspaceIdentity?: string;
    workspaceKey: string;
  }) => Promise<Record<string, string>> | Record<string, string>;
  /**
   * Optional external spawn admission hook for host-specific admission strategies.
   */
  waitForSpawnAdmission?: (context: {
    workspacePath: string;
    workspaceIdentity?: string;
    workspaceKey: string;
    signal?: AbortSignal;
  }) => Promise<void> | void;
  /**
   * Restart backoff and crash-loop stop per workspace (specs/process-lifecycle.md). Defaults to
   * `DEFAULT_RESTART_BACKOFF_OPTIONS`; tests shorten the delays.
   */
  restartBackoff?: Partial<RestartBackoffOptions>;
}

interface ManagedOrvletAgentProcess {
  parkingPermit?: WorktreeParkingUsePermit;
  /** This runtime's end was already counted by the restart backoff. */
  backoffRecorded?: boolean;
  client: OrvletProtocolClient;
  child: ChildProcessWithoutNullStreams;
  cleanupPromise?: Promise<void>;
  exited: boolean;
  firstCleanupReason?: AgentProcessCleanupReason;
  idleTimer?: ReturnType<typeof setTimeout>;
  readyAt?: number;
  readyReported: boolean;
  runtimeIdentity: OrvletAgentRuntimeIdentity;
  runtimeInstanceId: string;
  spawned: boolean;
  startedAt: number;
  terminationIntent?: AgentProcessTerminationIntent;
  workspace: {
    workspacePath: string;
    workspaceIdentity?: string;
  };
}

type AgentProcessCleanupReason =
  | "idle-timeout"
  | "idle-timeout-retry"
  | "manager-dispose"
  | "manager-dispose-retry"
  | "protocol-close"
  | "request-timeout"
  | "workspace-dispose"
  | "workspace-dispose-retry";

interface AgentProcessTerminationIntent {
  kind: "expected" | "watchdog_recycle";
  reason: Exclude<AgentProcessCleanupReason, "protocol-close">;
  requestedAt: number;
}

const E2E_COVERAGE_PRELOAD_SOURCE = `
const { takeCoverage } = require("node:v8");
const { writeFileSync } = require("node:fs");
const { resolve } = require("node:path");
const coverageDirectory = process.env.NODE_V8_COVERAGE;
let coverageFlushStarted = false;
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  const flushCoverage = () => {
    if (coverageFlushStarted) return;
    coverageFlushStarted = true;
    if (coverageDirectory) {
      writeFileSync(
        resolve(coverageDirectory, \`coverage-signal-\${process.pid}.marker\`),
        signal,
      );
    }
    try {
      takeCoverage();
    } catch (error) {
      if (coverageDirectory) {
        writeFileSync(
          resolve(coverageDirectory, \`coverage-signal-error-\${process.pid}.txt\`),
          error instanceof Error ? error.stack || error.message : String(error),
        );
      }
    }
    if (process.listenerCount(signal) !== 1) return;
    setTimeout(() => {
      process.exit(signal === "SIGINT" ? 130 : signal === "SIGTERM" ? 143 : 129);
    }, 1000);
  };
  process.prependListener(signal, flushCoverage);
}
if (coverageDirectory) {
  writeFileSync(resolve(coverageDirectory, \`coverage-ready-\${process.pid}.marker\`), "");
}
`;

let hostNodePtyPath: string | null | undefined;

/**
 * The agent's interactive terminals load the node-pty package this Host already uses, so a
 * packaged app needs no second copy (specs/interactive-terminals.md). Resolved once.
 */
function buildAgentNodePtyEnv(): Record<string, string> {
  if (hostNodePtyPath === undefined) {
    try {
      hostNodePtyPath = dirname(createRequire(import.meta.url).resolve("node-pty/package.json"));
    } catch {
      hostNodePtyPath = null;
    }
  }
  return hostNodePtyPath ? { ORVLET_NODE_PTY_PATH: hostNodePtyPath } : {};
}

let hostAstGrepPath: string | null | undefined;

/**
 * The agent's structural search tools load the @ast-grep/napi package this Host ships, like
 * node-pty (specs/patch-and-structural-edit-tools.md). Resolved once; absent means the agent
 * registers no ast_grep / ast_edit tools.
 */
function buildAgentAstGrepEnv(): Record<string, string> {
  if (hostAstGrepPath === undefined) {
    try {
      hostAstGrepPath = dirname(createRequire(import.meta.url).resolve("@ast-grep/napi/package.json"));
    } catch {
      hostAstGrepPath = null;
    }
  }
  return hostAstGrepPath ? { ORVLET_AST_GREP_NAPI_PATH: hostAstGrepPath } : {};
}

function buildE2EAgentCoverageEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const artifactDir = env.ORVLET_E2E_ARTIFACT_DIR?.trim();
  if (env.ORVLET_E2E_COVERAGE !== "1" || !artifactDir) {
    return {};
  }
  const directory = resolve(artifactDir, "coverage", "raw", "cli");
  mkdirSync(directory, { recursive: true });
  const preloadPath = resolve(directory, "orvlet-e2e-coverage-preload.cjs");
  // CLI bundle decompression may take longer in the early E2E window; normal shutdown
  // SIGTERM is received before the handler is registered; the NODE_OPTIONS preload in the analysis bundle covers this in advance.
  writeFileSync(preloadPath, E2E_COVERAGE_PRELOAD_SOURCE, "utf8");
  const requireOption = `--require=${JSON.stringify(preloadPath)}`;
  return {
    NODE_OPTIONS: [env.NODE_OPTIONS?.trim(), requireOption].filter(Boolean).join(" "),
    NODE_V8_COVERAGE: directory,
  };
}

/**
 * (CLI restart boundaries: the agent process for the same workspace is rebuilt — after idle
 * recycling or after a crash — and the first getClient lifts it up again). v4 subscribers
 * (sessions-index/workspace-config/conversation) hold state in the CLI process memory, so a
 * process change invalidates them — subscribers must re-subscribe after receiving this event.
 */
interface OrvletAgentRuntimeRestartedEvent {
  workspaceKey: string;
  runtimeIdentity: OrvletAgentRuntimeIdentity;
}

export interface OrvletAgentRuntimeLifecycleEvent {
  workspacePath: string;
  workspaceIdentity?: string;
  workspaceKey: string;
  runtimeIdentity: OrvletAgentRuntimeIdentity;
  state: "available" | "unavailable";
}

interface OrvletAgentRuntimeIdentity {
  generation: number;
  identity: string;
  processId?: number;
  workspaceKey: string;
  /** Process lane identifier; empty for the main lane. */
  lane?: string;
}

interface OrvletAgentSpawnPreflight {
  command: string;
  args: string[];
  requestedCwd: string;
  cwd: string;
  cwdSource: "command" | "workspace" | "workspace-fallback";
  commandPathKind: "absolute" | "path-search";
  commandExists: boolean | null;
  cwdExists: boolean;
}

const serviceLog = createServiceLogger("orvlet-agent");

const log = (...args: unknown[]) => serviceLog.info(undefined, ...args);
const warnLog = (...args: unknown[]) => serviceLog.warn(undefined, ...args);
const errorLog = (...args: unknown[]) => serviceLog.error(undefined, ...args);

const AGENT_STDERR_TAIL_MAX_LINES = 20;
const AGENT_STDERR_LINE_MAX_CHARS = 1_000;
const AGENT_STDERR_SENSITIVE_ASSIGNMENT_PATTERN =
  /(["']?(?:api[-_]?key|authorization|cookie|credential|password|secret|token)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;}]+)/gi;
const AGENT_STDERR_AUTH_SCHEME_PATTERN = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi;
const AGENT_STDERR_API_KEY_PATTERN = /\b(sk-)[A-Za-z0-9_-]{16,}\b/gi;

function redactAgentDiagnostic(value: string): string {
  return (
    value
      .replace(AGENT_STDERR_SENSITIVE_ASSIGNMENT_PATTERN, "$1<redacted>")
      .replace(AGENT_STDERR_AUTH_SCHEME_PATTERN, "$1 <redacted>")
      // Bare API keys must also be redacted before process diagnostics and production logs.
      .replace(AGENT_STDERR_API_KEY_PATTERN, "$1<redacted>")
  );
}

const debugLog = (...args: unknown[]) => {
  if (!isEffectiveDevelopmentNodeEnv()) {
    return;
  }
  serviceLog.debug(undefined, ...args);
};

function createAgentStderrTail(): {
  append(line: string): void;
  snapshot(): { lineCount: number; tail: string[] };
} {
  const tail: string[] = [];
  let lineCount = 0;

  return {
    append(line) {
      lineCount += 1;
      const redacted = redactAgentDiagnostic(line);
      const bounded =
        redacted.length > AGENT_STDERR_LINE_MAX_CHARS
          ? `${redacted.slice(0, AGENT_STDERR_LINE_MAX_CHARS)}…[truncated]`
          : redacted;
      tail.push(bounded);
      if (tail.length > AGENT_STDERR_TAIL_MAX_LINES) {
        tail.shift();
      }
    },
    snapshot() {
      return { lineCount, tail: [...tail] };
    },
  };
}

function parseArgsJson(raw: string | undefined): string[] | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) {
    return undefined;
  }
  const parsed = JSON.parse(trimmed) as unknown;
  if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== "string")) {
    throw new Error("ORVLET_AGENT_SERVER_ARGS_JSON must be a JSON string array");
  }
  return parsed;
}

function findUpward(relativePath: string): string | null {
  // Stops at the checkout's repository root (`.git` directory or worktree `gitdir` file), so a worktree
  // nested inside another checkout never runs the parent's agent (specs/standalone-desktop.md).
  return findUpwardWithinCheckout(relativePath);
}

async function buildOrvletAgentSpawnPreflight(
  command: OrvletAgentCommand,
  workspacePath: string,
  spawnFallbackCwd?: string,
): Promise<OrvletAgentSpawnPreflight> {
  const commandPathKind = isAbsolute(command.command) ? "absolute" : "path-search";
  const requestedCwd = command.cwd ?? workspacePath;
  const {
    cwd,
    usedFallback: shouldUseWorkspaceFallback,
    cwdExists,
  } = await resolveOrvletAgentSpawnCwd({ requestedCwd, workspacePath, spawnFallbackCwd });
  return {
    command: command.command,
    args: command.args ?? [],
    requestedCwd,
    cwd,
    cwdSource: shouldUseWorkspaceFallback
      ? "workspace-fallback"
      : command.cwd === undefined
        ? "workspace"
        : "command",
    commandPathKind,
    // An ENOENT from Node spawn may come from a missing command or a missing cwd.
    // Record both existence checks in the spawn preflight before treating a missing
    // workspace path as a reason to update the binary.
    commandExists: commandPathKind === "absolute" ? existsSync(command.command) : null,
    cwdExists,
  };
}

function resolveBundledWorkspaceOrvletAgentCommand(
  context: OrvletAgentCommandResolverContext,
): OrvletAgentCommand | null {
  // The upward search starts at process.cwd(), which for a packaged app is wherever it was launched from:
  // inside an untrusted checkout this would run that checkout's code with the app's permissions.
  if (!allowsWorkingDirectoryDiscovery(context.workingDirectoryDiscovery)) {
    return null;
  }
  const distEntrypoint = findUpward("apps/orvlet-cli/packages/cli/dist/orvlet.cjs");
  if (distEntrypoint) {
    const useBytecode =
      process.versions.electron && process.env.ORVLET_DESKTOP_AGENT_BYTECODE === "1";
    const entrypoint = useBytecode
      ? join(dirname(distEntrypoint), "orvlet.bytecode.cjs")
      : distEntrypoint;
    // This is a synchronous command resolver with an existsSync contract: a failed
    // bytecode check must not silently fall back to JS.
    if (useBytecode && !existsSync(entrypoint)) {
      throw new Error("The desktop agent bytecode is missing. Run pnpm build:desktop-agent:bytecode.");
    }
    return {
      command: process.execPath,
      args: [entrypoint, "app-server", "--stdio"],
      // The worker and Electron Node child use a different V8 snapshot; temporary storage is
      // prepared from the dist entrypoint so JS can continue.
      storagePreparationEntry: distEntrypoint,
      cwd: context.workspacePath,
      // The host runs in an Electron utility process, where process.execPath points at the
      // Electron Helper. Force Node operating mode so the integrated orvlet-agent is not
      // treated as an Electron/Chromium subprocess and does not initialize the GPU.
      env: { ELECTRON_RUN_AS_NODE: "1" },
    };
  }

  const sourceEntrypoint = findUpward("apps/orvlet-cli/packages/cli/src/main.ts");
  const tsxEntrypoint = findUpward("node_modules/.bin/tsx");
  if (!sourceEntrypoint || !tsxEntrypoint) {
    const checkoutRoot = findCheckoutRoot();
    if (checkoutRoot !== null && existsSync(join(checkoutRoot, "apps", "orvlet-cli"))) {
      // Inside an Orvlet checkout without a built agent: never fall through to a parent repository
      // or another agent, so tests and runs always exercise this checkout's code.
      throw new Error(
        `The Orvlet agent bundle is missing from this checkout (${join(checkoutRoot, "apps/orvlet-cli/packages/cli/dist/orvlet.cjs")}). ` +
          `Run \`${ORVLET_AGENT_BUILD_COMMAND}\` in ${checkoutRoot} (and \`pnpm install\` if dependencies are missing).`,
      );
    }
    return null;
  }
  return {
    command: tsxEntrypoint,
    args: [sourceEntrypoint, "app-server", "--stdio"],
    cwd: context.workspacePath,
  };
}

function resolveDeployedOrvletAgentBinaryCommand(
  context: OrvletAgentCommandResolverContext,
): OrvletAgentCommand | null {
  // The earlier resolver only recognized the ORVLET_AGENT_SERVER_COMMAND env and the monorepo source tree. Over SSH,
  // orvlet-server.cjs is deployed as a single file to ~/.orvlet/server/, the host process cwd is not a checkout and
  // the env is not inherited by ssh exec, so even a deployed ~/.orvlet/server/agents/orvlet/ agent was not found and
  // the first getClient threw "Orvlet agent server command is not configured". Reusing the candidate list of
  // findOrvletAgentRuntimeBinary (ORVLET_AGENT_BINARY_PATH, packagedResourcesPath, ~/.orvlet/server/agents/orvlet,
  // bundled-agents) resolves the deployed binary for both remote and packaged desktop layouts.
  const binaryPath = findOrvletAgentRuntimeBinary({
    workingDirectoryDiscovery: context.workingDirectoryDiscovery,
  });
  if (!binaryPath) {
    return null;
  }
  return {
    command: binaryPath,
    args: ORVLET_AGENT_RUNTIME.spawnArgs,
    cwd: context.workspacePath,
  };
}

function resolveElectronRuntimeOrvletAgentCommand(
  context: OrvletAgentCommandResolverContext,
): OrvletAgentCommand | null {
  // Packaged app: the host runs in an Electron utility process, so process.execPath points
  // at the Electron Helper, which embeds the Node runtime and orvlet-cli (target Electron 41
  // = Node 24.14.0). The app's own Electron Node runtime executes
  // resources/orvlet/orvlet.cjs directly, so no separate Node binary is packaged (about
  // 180MB down to about 16MB of platform-independent JS). process.versions.electron is the
  // gate: remote SSH/WSL hosts use the system Node and have no Electron, so they skip this
  // and use the original binary path; the two paths do not affect each other.
  if (!process.versions.electron) {
    return null;
  }
  const bundlePath = findOrvletAgentRuntimeNodeBundle({
    workingDirectoryDiscovery: context.workingDirectoryDiscovery,
  });
  if (!bundlePath) {
    return null;
  }
  return {
    command: process.execPath,
    args: [bundlePath, ...ORVLET_AGENT_RUNTIME.spawnArgs],
    storagePreparationEntry: bundlePath,
    cwd: context.workspacePath,
    // Key: the subprocess must start in pure Node mode, otherwise it will be treated as an
    // Electron/Chromium child process and initialize the GPU.
    env: { ELECTRON_RUN_AS_NODE: "1" },
  };
}

export function resolveDefaultOrvletAgentCommand(
  context: OrvletAgentCommandResolverContext,
): OrvletAgentCommand | null {
  const command = process.env.ORVLET_AGENT_SERVER_COMMAND?.trim();
  if (command) {
    return applyPresentationSurfaceToCommand(
      {
        command,
        args: parseArgsJson(process.env.ORVLET_AGENT_SERVER_ARGS_JSON) ?? ["app-server", "--stdio"],
        cwd: process.env.ORVLET_AGENT_SERVER_CWD?.trim() || context.workspacePath,
      },
      context.presentationSurface,
    );
  }

  // In order: the explicit ORVLET_AGENT_SERVER_COMMAND override → (development only) the checkout's source/dist,
  // so source changes take effect immediately → the packaged app's own orvlet.cjs on its Electron Node runtime →
  // a deployed native binary (remote SSH hosts). A packaged app never reaches the checkout step.
  const bundled =
    resolveBundledWorkspaceOrvletAgentCommand(context) ??
    resolveElectronRuntimeOrvletAgentCommand(context);
  return applyPresentationSurfaceToCommand(
    bundled
      ? { ...bundled, supportsStorageStartup: true }
      : resolveDeployedOrvletAgentBinaryCommand(context),
    context.presentationSurface,
  );
}

/**
 * The Orvlet terminal interface for a terminal handoff (specs/terminal-handoff.md): the same agent
 * CLI this Host runs (entry script, Electron-as-Node in the packaged app), started as the TUI with
 * `--resume <taskId>` instead of the stdio app server. Null when no agent command is available.
 */
export function resolveOrvletTerminalProgram(
  context: { workspacePath: string; workspaceIdentity?: string },
  taskId: string,
): { file: string; args: string[]; env: Record<string, string> } | null {
  const workspaceKey = context.workspaceIdentity?.trim() || context.workspacePath;
  const command = resolveDefaultOrvletAgentCommand({
    workspacePath: context.workspacePath,
    ...(context.workspaceIdentity ? { workspaceIdentity: context.workspaceIdentity } : {}),
    workspaceKey,
  });
  if (!command) return null;
  const serverArgs = new Set(ORVLET_AGENT_RUNTIME.spawnArgs);
  const args = (command.args ?? []).filter((arg) => !serverArgs.has(arg));
  return {
    file: command.command,
    args: [...args, "--resume", taskId],
    env: {
      ...command.env,
      [ORVLET_RUNTIME_ENV_KEY]: resolveOrvletRuntimeEnv(process.env),
      ...buildAgentWorkspaceIdentityEnv(context.workspaceIdentity),
      ...buildAgentNodePtyEnv(),
      ...buildAgentAstGrepEnv(),
      ...buildAgentCompileCacheEnv(command, { dataRootDir: getOrvletDataRootDir() }),
    },
  };
}

/**
 * The Orvlet CLI this Host runs (the same agent bundle and runtime as the stdio app server), for a
 * light command such as `orvlet video` (specs/video-creation.md, "Desktop"): the program and the
 * arguments that come before the command's own. Null when no agent command is available.
 */
export function resolveOrvletCliProgram(context: { workspacePath: string; workspaceIdentity?: string }): {
  file: string;
  args: string[];
  env: Record<string, string>;
} | null {
  const workspaceKey = context.workspaceIdentity?.trim() || context.workspacePath;
  const command = resolveDefaultOrvletAgentCommand({
    workspacePath: context.workspacePath,
    ...(context.workspaceIdentity ? { workspaceIdentity: context.workspaceIdentity } : {}),
    workspaceKey,
  });
  if (!command) return null;
  const serverArgs = new Set(ORVLET_AGENT_RUNTIME.spawnArgs);
  return {
    file: command.command,
    args: (command.args ?? []).filter((arg) => !serverArgs.has(arg)),
    env: { ...command.env, [ORVLET_RUNTIME_ENV_KEY]: resolveOrvletRuntimeEnv(process.env) },
  };
}

function applyPresentationSurfaceToCommand(
  command: OrvletAgentCommand | null,
  presentationSurface: OrvletAgentCommandResolverContext["presentationSurface"],
): OrvletAgentCommand | null {
  if (!command || presentationSurface !== "desktop") {
    return command;
  }

  const commandArgs = command.args ?? [];
  const args: string[] = [];
  for (let index = 0; index < commandArgs.length; index += 1) {
    const arg = commandArgs[index]!;
    if (arg === "--surface") {
      const nextArg = commandArgs[index + 1];
      // Bug cause: the old logic unconditionally consumed the next token, so a bare --surface
      // swallowed the following --stdio wait option and a custom agent command lost its protocol
      // start parameters. Only a clear option value belongs to --surface; other options continue
      // through the original argument chain.
      if (nextArg !== undefined && !nextArg.startsWith("-")) {
        index += 1;
      }
      continue;
    }
    if (arg.startsWith("--surface=")) {
      continue;
    }
    args.push(arg);
  }

  return {
    ...command,
    args: [...args, "--surface", "desktop"],
  };
}

function wrapOrvletAgentCommandWithStdioTapDevProxy(
  command: OrvletAgentCommand,
  workspaceKey: string,
): OrvletAgentCommand {
  const tapState = readOrvletStdioTapDevState();
  if (!tapState.enabled) {
    return command;
  }

  const tapScript = findUpward("scripts/dev/orvlet-stdio-tap.mjs");
  if (!tapScript) {
    debugLog("Orvlet stdio tap proxy enabled but script not found");
    return command;
  }

  // Development raw stdio: the data volume and message flow match the normal level-info log.
  // Only when the opt-in switch is enabled does the proxy write; production builds and default
  // development routes are unaffected.
  return {
    supportsStorageStartup: command.supportsStorageStartup,
    command: process.execPath,
    args: [
      tapScript,
      "--workspace-key",
      workspaceKey,
      "--log-dir",
      tapState.logDir,
      "--",
      command.command,
      ...(command.args ?? []),
    ],
    cwd: command.cwd,
    env: {
      ...command.env,
      ELECTRON_RUN_AS_NODE: "1",
    },
  };
}

export class OrvletAgentProcessManager {
  private readonly processesByWorkspaceKey = new Map<string, ManagedOrvletAgentProcess>();
  private readonly ownedProcesses = new Set<ManagedOrvletAgentProcess>();
  private readonly startingByWorkspaceKey = new Map<string, Promise<OrvletProtocolClient>>();
  private readonly restartGenerationByWorkspaceKey = new Map<string, number>();
  private readonly runtimeGenerationByWorkspaceKey = new Map<string, number>();
  private readonly availableRuntimeIdentityByWorkspaceKey = new Map<string, string>();
  private readonly startAdmissionAbortControllersByWorkspaceKey = new Map<
    string,
    Set<AbortController>
  >();
  private readonly storageStartupEmitter = new Emitter<{
    workspaceKey: string;
    snapshot: OrvletAgentStorageStartupSnapshot;
  }>();
  private readonly restartBackoffByWorkspaceKey = new Map<string, RestartBackoff>();
  private readonly lastUnexpectedExitByWorkspaceKey = new Map<
    string,
    { code: number | null; signal: string | null; detail?: string }
  >();
  private readonly startBlockEmitter = new Emitter<{
    workspaceKey: string;
    block: OrvletAgentRuntimeStartBlock | null;
  }>();
  /** The crash-loop stop of a workspace was set, updated or cleared. */
  readonly onStartBlockChanged = this.startBlockEmitter.event;
  readonly onStorageStartupChanged = this.storageStartupEmitter.event;

  getStorageStartupState(params: {
    workspacePath: string;
    workspaceIdentity?: string;
  }): OrvletAgentStorageStartupSnapshot | null {
    const managed = this.processesByWorkspaceKey.get(resolveWorkspaceKey(params));
    return managed
      ? {
          generation: managed.runtimeIdentity.generation,
          state: managed.client.storageStartup.snapshot ?? null,
        }
      : null;
  }

  private readonly commandResolver: OrvletAgentCommandResolver;
  private readonly presentationSurface: OrvletAgentProcessManagerOptions["presentationSurface"];
  private readonly requestTimeoutMs: number | undefined;
  private readonly processLifecycleReporter: RuntimeProcessLifecycleReporter | undefined;
  private readonly resolveSpawnEnv: OrvletAgentProcessManagerOptions["resolveSpawnEnv"];
  private readonly parkingAdmission: WorktreeParkingUseAdmission | undefined;
  private readonly waitForSpawnAdmission: OrvletAgentProcessManagerOptions["waitForSpawnAdmission"];
  private readonly spawnFallbackCwd: string | undefined;
  private readonly lane: string | undefined;
  private readonly idleTimeoutMs: number | undefined;
  private readonly restartBackoffOptions: Partial<RestartBackoffOptions> | undefined;
  private readonly runtimeRestartedEmitter = new Emitter<OrvletAgentRuntimeRestartedEvent>();
  private readonly runtimeLifecycleEmitter = new Emitter<OrvletAgentRuntimeLifecycleEvent>();
  private disposeAllInFlight: Promise<void> | undefined;
  private disposed = false;

  /** Runtime-restart notification (fires when generation > 1; v4 subscribers re-subscribe, see OrvletAgentRuntimeRestartedEvent). */
  readonly onRuntimeRestarted = this.runtimeRestartedEmitter.event;
  /** Runtime lifecycle notification: available after a real spawn, unavailable after the current protocol client closes. */
  readonly onRuntimeLifecycle = this.runtimeLifecycleEmitter.event;

  constructor(options?: OrvletAgentProcessManagerOptions) {
    this.commandResolver = options?.commandResolver ?? resolveDefaultOrvletAgentCommand;
    this.presentationSurface = options?.presentationSurface;
    this.requestTimeoutMs = options?.requestTimeoutMs;
    this.processLifecycleReporter = options?.processLifecycleReporter;
    this.resolveSpawnEnv = options?.resolveSpawnEnv;
    this.waitForSpawnAdmission = options?.waitForSpawnAdmission;
    this.parkingAdmission = options?.parkingAdmission;
    this.spawnFallbackCwd = options?.spawnFallbackCwd;
    this.lane = options?.lane?.trim() || undefined;
    this.idleTimeoutMs =
      options?.idleTimeoutMs && options.idleTimeoutMs > 0 ? options.idleTimeoutMs : undefined;
    this.restartBackoffOptions = options?.restartBackoff;
  }

  private resolvePresentationSurface(): OrvletAgentPresentationSurface | undefined {
    return typeof this.presentationSurface === "function"
      ? this.presentationSurface()
      : this.presentationSurface;
  }

  private restartBackoffFor(workspaceKey: string): RestartBackoff {
    let backoff = this.restartBackoffByWorkspaceKey.get(workspaceKey);
    if (!backoff) {
      backoff = new RestartBackoff(this.restartBackoffOptions);
      this.restartBackoffByWorkspaceKey.set(workspaceKey, backoff);
    }
    return backoff;
  }

  /** The crash-loop stop for a workspace, or null while restarts are allowed. */
  getStartBlock(params: {
    workspacePath: string;
    workspaceIdentity?: string;
  }): OrvletAgentRuntimeStartBlock | null {
    return this.describeStartBlock(resolveWorkspaceKey(params));
  }

  /**
   * "Try again": clears the crash-loop stop so the next getClient starts the runtime at once. If that
   * runtime fails at startup again, restarts stop again after that single failure.
   */
  resetStartBlock(params: { workspacePath: string; workspaceIdentity?: string }): void {
    const workspaceKey = resolveWorkspaceKey(params);
    const backoff = this.restartBackoffByWorkspaceKey.get(workspaceKey);
    if (!backoff) return;
    const wasBlocked = backoff.blocked;
    backoff.reset();
    if (wasBlocked) {
      log("Orvlet agent restart stop cleared by the user", { workspaceKey, lane: this.lane });
      this.startBlockEmitter.fire({ workspaceKey, block: null });
    }
  }

  private describeStartBlock(workspaceKey: string): OrvletAgentRuntimeStartBlock | null {
    const decision = this.restartBackoffByWorkspaceKey.get(workspaceKey)?.nextStart();
    if (decision?.kind !== "blocked") return null;
    const lastExit = this.lastUnexpectedExitByWorkspaceKey.get(workspaceKey);
    return {
      workspaceKey,
      failureCount: decision.failureCount,
      blockedAt: decision.blockedAt,
      ...(lastExit
        ? {
            lastExitCode: lastExit.code,
            lastExitSignal: lastExit.signal,
            ...(lastExit.detail ? { detail: lastExit.detail } : {}),
          }
        : {}),
    };
  }

  /**
   * Counts how a runtime ended, once. A runtime whose protocol closed without the Host asking for it
   * (no termination intent) failed; it is counted at the close, before its exit is observed, so a
   * caller that retries at once already sees the delay.
   */
  private recordRuntimeEnd(
    managed: ManagedOrvletAgentProcess,
    workspaceKey: string,
    unexpected: boolean,
  ): void {
    // A spawn error (the command could not be started) counts as a startup failure too.
    if (managed.backoffRecorded) return;
    managed.backoffRecorded = true;
    const backoff = this.restartBackoffFor(workspaceKey);
    const blocked = backoff.recordExit({ startedAt: managed.startedAt, unexpected });
    if (!unexpected) return;
    if (blocked) {
      warnLog("Orvlet agent failed at startup repeatedly; restarts are stopped until the user tries again", {
        workspaceKey,
        lane: this.lane,
        failureCount: backoff.snapshot().failureCount,
      });
      this.startBlockEmitter.fire({ workspaceKey, block: this.describeStartBlock(workspaceKey) });
      return;
    }
    const { notBefore, consecutiveFailures } = backoff.snapshot();
    const delayMs = Math.max(0, notBefore - Date.now());
    if (delayMs > 0) {
      log("Orvlet agent ended early; delaying the next start", {
        workspaceKey,
        lane: this.lane,
        consecutiveFailures,
        delayMs,
      });
    }
  }

  /** Waits out the restart delay, or refuses the start while restarts are stopped. */
  private async waitForRestartBackoff(workspaceKey: string, signal: AbortSignal): Promise<void> {
    const decision = this.restartBackoffFor(workspaceKey).nextStart();
    if (decision.kind === "blocked") {
      throw this.createStartBlockedError(workspaceKey);
    }
    await waitForRestartDelay(decision.delayMs, signal);
  }

  private createStartBlockedError(workspaceKey: string): Error & {
    code: typeof ORVLET_AGENT_RUNTIME_START_BLOCKED_CODE;
    startBlock: OrvletAgentRuntimeStartBlock | null;
  } {
    const block = this.describeStartBlock(workspaceKey);
    const count = block?.failureCount ?? 0;
    const error = new Error(
      `The agent stopped during startup ${count} ${count === 1 ? "time" : "times"} in a row, so Orvlet stopped restarting it.${
        block?.detail ? ` Last error: ${block.detail}` : ""
      } Choose Try again after fixing the cause.`,
    ) as Error & {
      code: typeof ORVLET_AGENT_RUNTIME_START_BLOCKED_CODE;
      startBlock: OrvletAgentRuntimeStartBlock | null;
    };
    error.code = ORVLET_AGENT_RUNTIME_START_BLOCKED_CODE;
    error.startBlock = block;
    return error;
  }

  private reportProcessLifecycle(
    callback: (reporter: RuntimeProcessLifecycleReporter) => void,
  ): void {
    const reporter = this.processLifecycleReporter;
    if (!reporter) {
      return;
    }

    try {
      callback(reporter);
    } catch (error) {
      // Process lifecycle reporting is side observation only; a temporary failure must not block agent start or recycling.
      warnLog("Orvlet agent process lifecycle reporter failed", error);
    }
  }

  private clearIdleTimer(managed: ManagedOrvletAgentProcess): void {
    if (managed.idleTimer) {
      clearTimeout(managed.idleTimer);
      delete managed.idleTimer;
    }
  }

  /**
   * Idle recycling: reset the timer on each in-flight request; if no request is still in flight
   * when the timer fires and the process remains the active current instance, recycle the whole
   * process tree (including any MCP processes below it) as expected/idle-timeout, not as a crash.
   * If new requests are in flight, do nothing and wait for the next reset.
   */
  private scheduleIdleReclaim(workspaceKey: string, managed: ManagedOrvletAgentProcess): void {
    if (!this.idleTimeoutMs || this.disposed || managed.exited) {
      return;
    }
    this.clearIdleTimer(managed);
    const timer = setTimeout(() => {
      delete managed.idleTimer;
      if (this.disposed || managed.exited) {
        return;
      }
      if (this.processesByWorkspaceKey.get(workspaceKey) !== managed) {
        return;
      }
      // A custom agent may clear old start requests first and then prepare storage; no
      // in-flight RPC at this point does not mean the process is idle.
      if (
        managed.client.pendingOperationRequestCount > 0 ||
        managed.client.storageStartup.isWaiting
      ) {
        return;
      }
      log("Orvlet agent process idle timeout; reclaiming", {
        workspaceKey,
        pid: managed.child.pid,
        runtimeIdentity: managed.runtimeIdentity.identity,
        idleTimeoutMs: this.idleTimeoutMs,
      });
      this.processesByWorkspaceKey.delete(workspaceKey);
      this.reportRuntimeUnavailable(managed);
      void this.cleanupManagedProcessWithRetry(
        managed,
        "idle-timeout",
        "idle-timeout-retry",
        "idle timeout",
      ).catch(() => undefined);
    }, this.idleTimeoutMs);
    // The idle timer must not keep the host process in the event loop.
    timer.unref?.();
    managed.idleTimer = timer;
  }

  private recordTerminationIntent(
    managed: ManagedOrvletAgentProcess,
    reason: AgentProcessCleanupReason,
  ): void {
    if (managed.firstCleanupReason) {
      return;
    }
    managed.firstCleanupReason = reason;
    if (reason === "protocol-close") {
      return;
    }
    // A protocol close may be the result of an agent crash; only a host-initiated recycle can
    // create a termination intent. The first cleanup reason is authoritative, so a later app quit
    // must not rewrite an already-recorded protocol close to expected.
    managed.terminationIntent = {
      kind: reason === "request-timeout" ? "watchdog_recycle" : "expected",
      reason,
      requestedAt: Date.now(),
    };
  }

  private reportRuntimeUnavailable(managed: ManagedOrvletAgentProcess): void {
    const workspaceKey = managed.runtimeIdentity.workspaceKey;
    if (
      this.availableRuntimeIdentityByWorkspaceKey.get(workspaceKey) !==
      managed.runtimeIdentity.identity
    ) {
      return;
    }
    this.availableRuntimeIdentityByWorkspaceKey.delete(workspaceKey);
    this.runtimeLifecycleEmitter.fire({
      workspacePath: managed.workspace.workspacePath,
      ...(managed.workspace.workspaceIdentity
        ? { workspaceIdentity: managed.workspace.workspaceIdentity }
        : {}),
      workspaceKey,
      runtimeIdentity: managed.runtimeIdentity,
      state: "unavailable",
    });
  }

  private reportRuntimeReady(managed: ManagedOrvletAgentProcess): void {
    if (
      !managed.spawned ||
      managed.exited ||
      managed.readyReported ||
      managed.readyAt == null ||
      typeof managed.child.pid !== "number"
    ) {
      return;
    }
    managed.readyReported = true;
    this.reportProcessLifecycle((reporter) =>
      reporter.onReady?.({
        pid: managed.child.pid!,
        provider: ORVLET_AGENT_PROVIDER,
        ...(this.lane ? { lane: this.lane } : {}),
        workspacePath: managed.workspace.workspacePath,
        readyAt: managed.readyAt!,
        startupDurationMs: Math.max(0, managed.readyAt! - managed.startedAt),
        runtimeGeneration: managed.runtimeIdentity.generation,
        runtimeInstanceId: managed.runtimeInstanceId,
      }),
    );
  }

  private cleanupManagedProcess(
    managed: ManagedOrvletAgentProcess,
    reason: AgentProcessCleanupReason,
    options: { reportError?: boolean } = {},
  ): Promise<void> {
    this.recordTerminationIntent(managed, reason);
    this.clearIdleTimer(managed);
    if (managed.cleanupPromise) {
      return managed.cleanupPromise;
    }

    // A protocol close only makes the client unusable; the corresponding OS process may still
    // exist. The cleanup Promise is attached to the managed process so that timeout, restart and
    // app quit can share the same idempotent cleanup without losing track of the retiring process.
    let cleanupCompleted = false;
    const cleanupPromise = managed.client
      .disposeAndWait()
      .then(() => {
        cleanupCompleted = true;
        log("Orvlet agent process cleanup completed", {
          workspaceKey: managed.runtimeIdentity.workspaceKey,
          pid: managed.child.pid,
          runtimeIdentity: managed.runtimeIdentity.identity,
          reason,
        });
      })
      .finally(() => {
        if (managed.cleanupPromise === cleanupPromise) {
          delete managed.cleanupPromise;
        }
        if (cleanupCompleted) {
          this.ownedProcesses.delete(managed);
          managed.parkingPermit?.release();
          delete managed.parkingPermit;
        }
      });
    managed.cleanupPromise = cleanupPromise;
    if (options.reportError !== false) {
      void cleanupPromise.catch((error) => {
        errorLog("Orvlet agent process cleanup failed", {
          workspaceKey: managed.runtimeIdentity.workspaceKey,
          pid: managed.child.pid,
          runtimeIdentity: managed.runtimeIdentity.identity,
          reason,
          error,
        });
      });
    }
    return cleanupPromise;
  }

  private async cleanupManagedProcessForShutdown(managed: ManagedOrvletAgentProcess): Promise<void> {
    await this.cleanupManagedProcessWithRetry(
      managed,
      "manager-dispose",
      "manager-dispose-retry",
      "manager dispose",
    );
  }

  private async cleanupManagedProcessWithRetry(
    managed: ManagedOrvletAgentProcess,
    reason: AgentProcessCleanupReason,
    retryReason: AgentProcessCleanupReason,
    retryScope: string,
  ): Promise<void> {
    try {
      // The first cleanup may only observe an intermediate process-tree/exit state; if the
      // retry succeeds, do not escalate the first rejection to a production error. The final
      // failure is still reported once by this method.
      await this.cleanupManagedProcess(managed, reason, { reportError: false });
    } catch (firstError) {
      // The exit event may lag briefly, so the first cleanup can report the root as remaining.
      // On restart/app quit this intermediate state must not be exposed to the caller; retry
      // cleanup so any real remains are thrown out by the second cleanup.
      const cleanupError = firstError as NodeJS.ErrnoException;
      warnLog(`Orvlet agent process cleanup retrying during ${retryScope}`, {
        workspaceKey: managed.runtimeIdentity.workspaceKey,
        pid: managed.child.pid,
        runtimeIdentity: managed.runtimeIdentity.identity,
        cleanupStage: reason,
        errorName: firstError instanceof Error ? firstError.name || "Error" : "UnknownError",
        ...(typeof cleanupError.code === "string" ? { errorCode: cleanupError.code } : {}),
        error: firstError,
      });
      try {
        await this.cleanupManagedProcess(managed, retryReason, { reportError: false });
      } catch (finalError) {
        errorLog("Orvlet agent process cleanup failed", {
          workspaceKey: managed.runtimeIdentity.workspaceKey,
          pid: managed.child.pid,
          runtimeIdentity: managed.runtimeIdentity.identity,
          reason: retryReason,
          retryScope,
          error: finalError,
        });
        throw finalError;
      }
    }
  }

  async getClient(params: {
    workspacePath: string;
    workspaceIdentity?: string;
  }): Promise<OrvletProtocolClient> {
    if (this.disposed) {
      throw new Error("Orvlet agent process manager is disposed.");
    }
    const workspaceKey = resolveWorkspaceKey(params);
    const existing = this.processesByWorkspaceKey.get(workspaceKey);
    if (existing && !existing.child.killed) {
      return existing.client;
    }

    const starting = this.startingByWorkspaceKey.get(workspaceKey);
    if (starting) {
      const waitStartedAt = Date.now();
      log("Orvlet agent process start already in progress", {
        workspaceKey,
      });
      const client = await starting;
      log("Orvlet agent process start wait completed", {
        workspaceKey,
        durationMs: Date.now() - waitStartedAt,
      });
      return client;
    }

    // After agent start, host warmup and the UI's first readWorkspacePresentation/sendPrompt
    // may enter getClient simultaneously. Key the start Promise by workspaceKey so the same
    // workspace does not spawn twice.
    const startGeneration = this.restartGenerationByWorkspaceKey.get(workspaceKey) ?? 0;
    const admissionAbortController = new AbortController();
    let controllers = this.startAdmissionAbortControllersByWorkspaceKey.get(workspaceKey);
    if (!controllers) {
      controllers = new Set<AbortController>();
      this.startAdmissionAbortControllersByWorkspaceKey.set(workspaceKey, controllers);
    }
    controllers.add(admissionAbortController);
    const startPromise = this.startClient(
      params,
      workspaceKey,
      startGeneration,
      admissionAbortController.signal,
    );
    this.startingByWorkspaceKey.set(workspaceKey, startPromise);
    try {
      return await startPromise;
    } finally {
      controllers.delete(admissionAbortController);
      if (controllers.size === 0) {
        this.startAdmissionAbortControllersByWorkspaceKey.delete(workspaceKey);
      }
      if (this.startingByWorkspaceKey.get(workspaceKey) === startPromise) {
        this.startingByWorkspaceKey.delete(workspaceKey);
      }
    }
  }

  /**
   * Read-only runtime client for passive observers; avoids the hidden spawn that getClient would trigger.
   */
  getExistingClient(params: {
    workspacePath: string;
    workspaceIdentity?: string;
  }): OrvletProtocolClient | undefined {
    const managed = this.processesByWorkspaceKey.get(resolveWorkspaceKey(params));
    return managed && !managed.child.killed ? managed.client : undefined;
  }

  /** Currently managed live runtimes (pid + workspace + client). */
  listManagedProcesses(): Array<{
    pid: number;
    workspacePath: string;
    workspaceIdentity?: string;
    lane?: string;
    client: OrvletProtocolClient;
  }> {
    const result: Array<{
      pid: number;
      workspacePath: string;
      workspaceIdentity?: string;
      lane?: string;
      client: OrvletProtocolClient;
    }> = [];
    for (const managed of this.processesByWorkspaceKey.values()) {
      if (managed.exited || managed.child.killed || typeof managed.child.pid !== "number") continue;
      result.push({
        pid: managed.child.pid,
        workspacePath: managed.workspace.workspacePath,
        ...(managed.workspace.workspaceIdentity
          ? { workspaceIdentity: managed.workspace.workspaceIdentity }
          : {}),
        ...(this.lane ? { lane: this.lane } : {}),
        client: managed.client,
      });
    }
    return result;
  }

  /** Mark the agent service ready for the first provider/model call; each runtime is reported only once. */
  markReady(
    params: { workspacePath: string; workspaceIdentity?: string },
    client: OrvletProtocolClient,
  ): void {
    const managed = this.processesByWorkspaceKey.get(resolveWorkspaceKey(params));
    if (!managed || managed.client !== client || managed.readyAt != null || managed.exited) {
      return;
    }
    managed.readyAt = Date.now();
    // getClient may return during an earlier ChildProcess exit/spawn event while a new runtime
    // replacement is in progress; only return once the process reports ready, and let spawn
    // return guarantee the start → ready order.
    this.reportRuntimeReady(managed);
  }

  private async startClient(
    params: { workspacePath: string; workspaceIdentity?: string }, workspaceKey: string,
    startGeneration: number, admissionSignal: AbortSignal,
  ): Promise<OrvletProtocolClient> {
    const permit = await this.parkingAdmission?.acquireUse(params);
    try {
      const client = await this.startClientAdmitted(params, workspaceKey, startGeneration, admissionSignal);
      const managed = this.processesByWorkspaceKey.get(workspaceKey);
      if (managed?.client === client && this.ownedProcesses.has(managed)) managed.parkingPermit = permit;
      else permit?.release();
      return client;
    } catch (error) { permit?.release(); throw error; }
  }

  private async startClientAdmitted(
    params: {
      workspacePath: string;
      workspaceIdentity?: string;
    },
    workspaceKey: string,
    startGeneration: number,
    admissionSignal: AbortSignal,
  ): Promise<OrvletProtocolClient> {
    const startStartedAt = Date.now();
    // Restart backoff and crash-loop stop (specs/process-lifecycle.md). Before any other await, so a
    // start cancelled while it waits (workspace dispose, manager dispose) spawns nothing; the
    // generation and admission checks below still run after it.
    await this.waitForRestartBackoff(workspaceKey, admissionSignal);
    const resolveCommandStartedAt = Date.now();
    const presentationSurface = this.resolvePresentationSurface();
    const command = await this.commandResolver({
      ...params,
      ...(presentationSurface ? { presentationSurface } : {}),
      workspaceKey,
    });
    const resolveCommandDurationMs = Date.now() - resolveCommandStartedAt;
    if (!command) {
      throw new Error(
        "Orvlet agent server command is not configured. Set ORVLET_AGENT_SERVER_COMMAND before integration.",
      );
    }
    if (admissionSignal.aborted) {
      throw admissionSignal.reason ?? new Error("Orvlet agent process start was cancelled.");
    }
    const effectiveCommand = wrapOrvletAgentCommandWithStdioTapDevProxy(command, workspaceKey);
    log("Orvlet agent command resolved", {
      workspaceKey,
      command: command.command,
      effectiveCommand: effectiveCommand.command,
      resolveCommandDurationMs,
    });

    // Helper recovery may begin during command resolution; wait once first so env
    // resolution uses the recovered broker rather than the old spawn boundary.
    await this.waitForSpawnAdmission?.({ ...params, workspaceKey, signal: admissionSignal });

    // Spawn env may shadow a same-named shell variable inherited from process.env, but
    // command.env (install-specific) still keeps the highest priority.
    const spawnEnv = (await this.resolveSpawnEnv?.({ ...params, workspaceKey })) ?? {};
    if (this.disposed) {
      // The app may have closed while warmup was finishing command/env resolution.
      // Spawning now would bypass disposeAllAndWait's snapshot and rebuild an unmanaged host agent process.
      throw new Error("Orvlet agent process manager is disposed.");
    }
    if ((this.restartGenerationByWorkspaceKey.get(workspaceKey) ?? 0) !== startGeneration) {
      // A restart may reboot an individual workspace. If an old start request resumes after
      // the restart, it must not spawn or write back to the process pool, or the old agent
      // would overwrite the new configuration.
      throw new Error("Orvlet agent process start was cancelled.");
    }
    // The cwd check also yields to the event loop, so it must run after admission and before
    // the interim disposal check.
    const spawnPreflight = await buildOrvletAgentSpawnPreflight(
      effectiveCommand,
      params.workspacePath,
      this.spawnFallbackCwd,
    );
    admissionSignal.throwIfAborted();
    // Env resolution is synchronous, but the recovery barrier may reopen during this time; wait
    // and re-examine generations before spawn instead of relying on the first admission.
    await this.waitForSpawnAdmission?.({ ...params, workspaceKey, signal: admissionSignal });
    if (this.disposed) {
      throw new Error("Orvlet agent process manager is disposed.");
    }
    if ((this.restartGenerationByWorkspaceKey.get(workspaceKey) ?? 0) !== startGeneration) {
      throw new Error("Orvlet agent process start was cancelled.");
    }
    // When started from local development, the agent child also gets
    // ORVLET_RUNTIME_ENV=development; do not forward NODE_ENV, so user shell/runtime variables
    // cannot affect Orvlet's operating mode or leak into the Bash tool.
    const runtimeEnv = resolveOrvletRuntimeEnv(process.env);
    log("Orvlet agent spawn preflight", {
      workspaceKey,
      spawnPreflight,
    });
    const detached = shouldSpawnInDetachedProcessGroup();
    // The agent runs in its own process group so the whole tree (runtime, MCP and LSP servers) can be
    // stopped together. The parent-death watchdog ends
    // that group if this Host dies without stopping it (specs/process-lifecycle.md).
    const launch = detached
      ? wrapWithParentDeathWatchdog(effectiveCommand.command, spawnPreflight.args, {
          platform: process.platform,
        })
      : { file: effectiveCommand.command, args: spawnPreflight.args, wrapped: false };
    // Work offline (specs/offline-mode.md): this exact agent spawn guards itself, so it is not wrapped
    // in the offline Seatbelt profile (its own command sandbox cannot run nested). Only this spawn is
    // exempt; nothing in a child's environment exempts anything.
    const withdrawOfflineExemption = exemptSpawnFromOfflineWrap({ file: launch.file, args: [...launch.args] });
    const child = spawn(launch.file, [...launch.args], {
      cwd: spawnPreflight.cwd,
      detached,
      env: {
        ...sanitizeOrvletRuntimeEnv(process.env),
        [ORVLET_RUNTIME_ENV_KEY]: runtimeEnv,
        ...spawnEnv,
        ...effectiveCommand.env,
        // Identity/isolation uses workspaceIdentity; cwd continues to use workspacePath.
        ...buildAgentWorkspaceIdentityEnv(params.workspaceIdentity),
        ...buildE2EAgentCoverageEnv(),
        ...buildAgentNodePtyEnv(),
        ...buildAgentAstGrepEnv(),
        ...buildAgentCompileCacheEnv(effectiveCommand, { dataRootDir: getOrvletDataRootDir() }),
      },
      stdio: (launch.wrapped
        ? withParentDeathWatchdogStdio(["pipe", "pipe", "pipe"])
        : ["pipe", "pipe", "pipe"]) as ["pipe", "pipe", "pipe"],
    }) as ChildProcessWithoutNullStreams;
    // Used by the spawn above; withdrawn in case the spawn never reached the guard.
    withdrawOfflineExemption();
    if (launch.wrapped) attachParentDeathWatchdog(child);
    const startedAt = Date.now();
    const stderrTail = createAgentStderrTail();
    const transport = new OrvletStdioTransport(child, {
      onStderrLine: (line) => {
        const diagnostic = parseOrvletProcessDiagnostic(line);
        if (diagnostic && typeof child.pid === "number") {
          // Reason: only the preserved exit tail would miss a live runtime's exception;
          // reporting does not depend on the debug switch. Identify the child by pid and
          // do not check the current workspace, to avoid attributing a late exception from
          // a process that has already been restarted.
          this.reportProcessLifecycle((reporter) =>
            reporter.onException?.({
              pid: child.pid!,
              provider: ORVLET_AGENT_PROVIDER,
              ...(this.lane ? { lane: this.lane } : {}),
              workspacePath: params.workspacePath,
              runtimeGeneration,
              runtimeInstanceId,
              diagnostic: {
                ...diagnostic,
                // Redaction can lengthen the text, so truncate again to avoid IPC schema
                // rejection of legitimate diagnostics.
                name: redactAgentDiagnostic(diagnostic.name).slice(
                  0,
                  ORVLET_PROCESS_DIAGNOSTIC_NAME_MAX_CHARS,
                ),
                message: redactAgentDiagnostic(diagnostic.message).slice(
                  0,
                  ORVLET_PROCESS_DIAGNOSTIC_MESSAGE_MAX_CHARS,
                ),
                ...(diagnostic.stack !== undefined
                  ? {
                      stack: redactAgentDiagnostic(diagnostic.stack).slice(
                        0,
                        ORVLET_PROCESS_DIAGNOSTIC_STACK_MAX_CHARS,
                      ),
                    }
                  : {}),
              },
            }),
          );
          return;
        }
        stderrTail.append(line);
        debugLog(line);
      },
      // The child is started with detached=true, so its pid is also the process group id the Host
      // owns; after an unusual root exit, cleanup can still reclaim the descendants by group.
      ...(child.pid ? { ownedProcessGroupId: child.pid } : {}),
    });
    const client = new OrvletProtocolClient(transport, {
      requireStorageStartup: effectiveCommand.supportsStorageStartup,
      requestTimeoutMs: this.requestTimeoutMs,
    });
    // After the agent process restarts, the host still needs a runtime identity to
    // distinguish new subscriptions and running commands from the old ones. The provider
    // registry is restored by the new worker from its environment config, so the UI does
    // not need to reboot.
    const runtimeGeneration = (this.runtimeGenerationByWorkspaceKey.get(workspaceKey) ?? 0) + 1;
    this.runtimeGenerationByWorkspaceKey.set(workspaceKey, runtimeGeneration);
    // Lifecycle events need this runtime's opaque identity; it cannot reuse the
    // workspaceKey as the agreement identity.
    const runtimeInstanceId = `agent-${randomUUID()}`;
    const runtimeIdentity: OrvletAgentRuntimeIdentity = {
      generation: runtimeGeneration,
      identity: this.lane
        ? `${workspaceKey}:${runtimeGeneration}:${child.pid ?? "unknown"}:${this.lane}`
        : `${workspaceKey}:${runtimeGeneration}:${child.pid ?? "unknown"}`,
      ...(typeof child.pid === "number" ? { processId: child.pid } : {}),
      ...(this.lane ? { lane: this.lane } : {}),
      workspaceKey,
    };
    const managed: ManagedOrvletAgentProcess = {
      child,
      client,
      exited: false,
      readyReported: false,
      runtimeIdentity,
      runtimeInstanceId,
      spawned: false,
      startedAt,
      workspace: {
        workspacePath: params.workspacePath,
        ...(params.workspaceIdentity ? { workspaceIdentity: params.workspaceIdentity } : {}),
      },
    };
    this.processesByWorkspaceKey.set(workspaceKey, managed);
    this.ownedProcesses.add(managed);
    const publishStorage = () => {
      if (this.processesByWorkspaceKey.get(workspaceKey) !== managed) return;
      if (client.storageStartup.isWaiting) this.clearIdleTimer(managed);
      else if (
        client.storageStartup.snapshot?.phase === "ready" &&
        client.pendingOperationRequestCount === 0
      ) {
        this.scheduleIdleReclaim(workspaceKey, managed);
      }
      this.storageStartupEmitter.fire({
        workspaceKey,
        snapshot: { generation: runtimeGeneration, state: client.storageStartup.snapshot ?? null },
      });
    };
    client.storageStartup.onDidChange(publishStorage);
    publishStorage();
    if (this.idleTimeoutMs) {
      client.onPendingRequestsDrained(() => this.scheduleIdleReclaim(workspaceKey, managed));
    }
    child.once("spawn", () => {
      managed.spawned = true;
      // Node spawn() returns a ChildProcess first and may still report cwd/command ENOENT.
      // The old code published runtimeRestarted before a successful spawn, so subscribers
      // reconnected and started again, forming a failed-start -> fake-restart storm.
      // Only the spawn event means the new CLI is actually running, so it is safe
      // to notify v4 subscribers to re-subscribe.
      if (runtimeGeneration > 1 && this.processesByWorkspaceKey.get(workspaceKey) === managed) {
        this.runtimeRestartedEmitter.fire({ workspaceKey, runtimeIdentity });
      }
      if (this.processesByWorkspaceKey.get(workspaceKey) === managed) {
        this.availableRuntimeIdentityByWorkspaceKey.set(workspaceKey, runtimeIdentity.identity);
        this.runtimeLifecycleEmitter.fire({
          workspacePath: params.workspacePath,
          ...(params.workspaceIdentity ? { workspaceIdentity: params.workspaceIdentity } : {}),
          workspaceKey,
          runtimeIdentity,
          state: "available",
        });
      }
      if (typeof child.pid === "number") {
        this.reportProcessLifecycle((reporter) =>
          reporter.onSpawn({
            pid: child.pid!,
            provider: ORVLET_AGENT_PROVIDER,
            ...(this.lane ? { lane: this.lane } : {}),
            workspacePath: params.workspacePath,
            command: effectiveCommand.command,
            args: effectiveCommand.args ?? [],
            startedAt,
            runtimeGeneration,
            runtimeInstanceId,
          }),
        );
      }
      this.reportRuntimeReady(managed);
      log("Orvlet agent process started", {
        workspaceKey,
        command: effectiveCommand.command,
        cwd: spawnPreflight.cwd,
        pid: child.pid,
        durationMs: Date.now() - startStartedAt,
      });
    });
    child.once("error", (error) => {
      errorLog(
        `Orvlet agent process error${this.processLifecycleReporter?.onError ? ` ${ORVLET_AGENT_LIFECYCLE_LOG_MARKER}` : ""}`,
        {
          workspaceKey,
          pid: child.pid,
          runtimeIdentity: runtimeIdentity.identity,
          errorName: error.name,
          errorMessage: error.message,
          errorStack: error.stack,
          spawnPreflight,
        },
      );
      const errno = error as NodeJS.ErrnoException;
      this.reportProcessLifecycle((reporter) =>
        reporter.onError?.({
          pid: typeof child.pid === "number" ? child.pid : null,
          provider: ORVLET_AGENT_PROVIDER,
          ...(this.lane ? { lane: this.lane } : {}),
          workspacePath: params.workspacePath,
          command: effectiveCommand.command,
          args: effectiveCommand.args ?? [],
          errorName: error.name || "Error",
          ...(typeof errno.code === "string" ? { errorCode: errno.code } : {}),
          errorMessage: error.message,
          ...(error.stack ? { errorStack: error.stack } : {}),
          runtimeGeneration,
          runtimeInstanceId,
          occurredAt: Date.now(),
        }),
      );
      if (child.pid == null) {
        this.ownedProcesses.delete(managed);
      }
      this.recordRuntimeEnd(managed, workspaceKey, true);
    });
    child.once("exit", async (code, signal) => {
      managed.exited = true;
      this.clearIdleTimer(managed);
      const endedAt = Date.now();
      const terminationKind = managed.terminationIntent?.kind ?? "unexpected";
      // A protocol/stream failure first triggers protocol-close, then the host recycles
      // the process with SIGTERM. If only the active termination intent were sent, the
      // desktop would see only the final signal and could not distinguish a protocol
      // failure from a controlled exit; keep the first cleanup cause as the root cause.
      const terminationReason = managed.terminationIntent?.reason ?? managed.firstCleanupReason;
      // The protocol failed immediately, but exit comes first with stderr EOF; keep the old runtime's closed identity as the final diagnosis.
      await transport.waitForStderrDrain();
      const stderr = stderrTail.snapshot();
      const exitContext = {
        workspaceKey,
        pid: child.pid,
        runtimeIdentity: runtimeIdentity.identity,
        code,
        signal,
        terminationKind,
        terminationReason,
      };
      this.recordRuntimeEnd(managed, workspaceKey, terminationKind === "unexpected");
      if (terminationKind === "unexpected") {
        const detail = [...stderr.tail].reverse().find((line) => line.trim().length > 0)?.trim();
        this.lastUnexpectedExitByWorkspaceKey.set(workspaceKey, {
          code,
          signal,
          ...(detail ? { detail: detail.slice(0, 500) } : {}),
        });
        if (this.restartBackoffByWorkspaceKey.get(workspaceKey)?.blocked) {
          // The stop was set at the protocol close; now its exit status and stderr are known.
          this.startBlockEmitter.fire({ workspaceKey, block: this.describeStartBlock(workspaceKey) });
        }
      }
      // Previous logs showed a new "process started" but lacked the old pid's output path.
      // After a native agent crash, the UI only saw protocol-close / "session is not
      // active" and could not tell whether the agent crashed or was being restarted.
      log("Orvlet agent process exited", exitContext);
      if (terminationKind === "unexpected") {
        // An unexpected exit is only written to stderr, not to the exit code: stderr was
        // previously debug-only, and production logs leave code=1, which is not unusual.
        // Exit code alone cannot decide: a signal crash and a long-running agent exiting
        // 0 on its own are both unpredictable. Independent lifecycle events, clearly
        // marked in the packaged logs, avoid Electron repeating the JS and unexpected
        // classification.
        errorLog(
          `Orvlet agent process exited unexpectedly${this.processLifecycleReporter ? ` ${ORVLET_AGENT_LIFECYCLE_LOG_MARKER}` : ""}`,
          {
            ...exitContext,
            stderr,
          },
        );
      }
      if (typeof child.pid === "number") {
        this.reportProcessLifecycle((reporter) =>
          reporter.onExit({
            pid: child.pid!,
            provider: ORVLET_AGENT_PROVIDER,
            ...(this.lane ? { lane: this.lane } : {}),
            workspacePath: params.workspacePath,
            exitCode: code,
            signal,
            endedAt,
            terminationKind,
            runtimeReady: managed.readyAt != null,
            ...(terminationReason ? { terminationReason } : {}),
            runtimeGeneration,
            runtimeInstanceId,
            uptimeMs: Math.max(0, endedAt - startedAt),
            stderrLineCount: stderr.lineCount,
            ...(terminationKind === "unexpected" && stderr.tail.length > 0
              ? { stderrTail: stderr.tail }
              : {}),
          }),
        );
      }
    });
    client.onRequestTimeout((event) => {
      if (this.processesByWorkspaceKey.get(workspaceKey) !== managed) {
        return;
      }
      if (event.method === "workspace/cancelGenerateText") {
        warnLog(
          "Orvlet agent cancel notification timed out; keeping client (best-effort control plane)",
          {
            workspaceKey,
            method: event.method,
            requestId: event.requestId,
            timeoutMs: event.timeoutMs,
            pid: child.pid,
          },
        );
        return;
      }
      warnLog("Orvlet agent request timed out; disposing stale protocol client", {
        workspaceKey,
        method: event.method,
        requestId: event.requestId,
        timeoutMs: event.timeoutMs,
        pid: child.pid,
      });
      this.processesByWorkspaceKey.delete(workspaceKey);
      this.reportRuntimeUnavailable(managed);
      // A timeout means the request/reply link is no longer reliable. The old implementation
      // only rejected the current request, but the child had not yet exited, so the workspace
      // kept using a bad client and timed out repeatedly. Recycle the process tree here so the
      // next getClient receives a clean app-server.
      void this.cleanupManagedProcessWithRetry(
        managed,
        "request-timeout",
        "request-timeout",
        "request timeout",
      ).catch(() => undefined);
    });
    client.onClose(() => {
      const wasActiveClient = this.processesByWorkspaceKey.get(workspaceKey) === managed;
      this.recordRuntimeEnd(managed, workspaceKey, managed.terminationIntent === undefined);
      log("Orvlet agent protocol client closed", {
        workspaceKey,
        pid: child.pid,
        runtimeIdentity: runtimeIdentity.identity,
        wasActiveClient,
      });
      if (wasActiveClient) {
        this.processesByWorkspaceKey.delete(workspaceKey);
      }
      this.reportRuntimeUnavailable(managed);
      if (this.ownedProcesses.has(managed)) {
        // The root child exiting does not mean the same group's MCP processes have gone away on
        // protocol close; release host ownership of the original process group only after
        // recycling completes.
        void this.cleanupManagedProcessWithRetry(
          managed,
          "protocol-close",
          "protocol-close",
          "protocol close",
        ).catch(() => undefined);
      }
    });
    return client;
  }

  async getRuntimeIdentity(params: {
    workspacePath: string;
    workspaceIdentity?: string;
  }): Promise<OrvletAgentRuntimeIdentity> {
    const workspaceKey = resolveWorkspaceKey(params);
    const managed = this.processesByWorkspaceKey.get(workspaceKey);
    // Runtime identity is a lookup interface, but the old implementation reused the startup-type
    // getClient, causing provider passive detection and workspace conservation to hidden-spawn
    // the agent CLI.
    if (!managed || managed.exited || managed.child.killed) {
      throw new Error("Orvlet agent runtime identity is unavailable.");
    }
    return managed.runtimeIdentity;
  }

  async canStart(params: {
    workspacePath: string;
    workspaceIdentity?: string;
  }): Promise<{ available: boolean; workspaceKey: string; reason?: string }> {
    const workspaceKey = resolveWorkspaceKey(params);
    try {
      const presentationSurface = this.resolvePresentationSurface();
      const command = await this.commandResolver({
        ...params,
        ...(presentationSurface ? { presentationSurface } : {}),
        workspaceKey,
      });
      return command
        ? { available: true, workspaceKey }
        : {
            available: false,
            workspaceKey,
            reason: "ORVLET_AGENT_SERVER_COMMAND is not configured",
          };
    } catch (error) {
      return {
        available: false,
        workspaceKey,
        reason: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async disposeWorkspace(params: {
    workspacePath: string;
    workspaceIdentity?: string;
  }): Promise<void> {
    const workspaceKey = resolveWorkspaceKey(params);
    this.restartGenerationByWorkspaceKey.set(
      workspaceKey,
      (this.restartGenerationByWorkspaceKey.get(workspaceKey) ?? 0) + 1,
    );
    this.abortPendingStarts(workspaceKey);
    const managed = this.processesByWorkspaceKey.get(workspaceKey);
    this.processesByWorkspaceKey.delete(workspaceKey);
    // A start promise may still be in flight when dispose runs; removing it from the
    // tracking table lets recovery/UI open another spawn on the next getClient, and the
    // previous promise may then resolve and repeat the process, forming a spawn/dispose
    // storm for the same workspace. Generation checks make the old promise fail before a
    // real spawn, and the finally block cleans the map by promise identity.
    if (managed) {
      // restartWorkspaceProcess only recovers the current workspace's agent; it must not
      // reuse disposeAll, which would mark the whole manager closed and prevent later
      // first/preheat starts from being re-heated.
      this.reportRuntimeUnavailable(managed);
      await this.cleanupManagedProcessWithRetry(
        managed,
        "workspace-dispose",
        "workspace-dispose-retry",
        "workspace dispose",
      );
    }
  }

  private abortPendingStarts(
    workspaceKey: string,
    reason = new Error("Orvlet agent process start was cancelled."),
  ): void {
    const controllers = this.startAdmissionAbortControllersByWorkspaceKey.get(workspaceKey);
    if (!controllers) {
      return;
    }
    for (const controller of controllers) {
      controller.abort(reason);
    }
  }

  private abortAllPendingStarts(
    reason = new Error("Orvlet agent process manager is disposed."),
  ): void {
    for (const workspaceKey of this.startAdmissionAbortControllersByWorkspaceKey.keys()) {
      this.abortPendingStarts(workspaceKey, reason);
    }
  }

  disposeAll(): void {
    this.disposed = true;
    this.storageStartupEmitter.dispose();
    this.startBlockEmitter.dispose();
    this.abortAllPendingStarts();
    for (const managed of this.ownedProcesses) {
      this.recordTerminationIntent(managed, "manager-dispose");
      this.reportRuntimeUnavailable(managed);
      managed.client.dispose();
    }
    this.processesByWorkspaceKey.clear();
    this.startingByWorkspaceKey.clear();
  }

  async disposeAllAndWait(): Promise<void> {
    if (this.disposeAllInFlight) {
      return this.disposeAllInFlight;
    }
    this.disposed = true;
    this.storageStartupEmitter.dispose();
    this.startBlockEmitter.dispose();
    this.abortAllPendingStarts();

    const managedProcesses = [...this.ownedProcesses];
    for (const managed of managedProcesses) {
      this.reportRuntimeUnavailable(managed);
    }
    this.processesByWorkspaceKey.clear();
    this.startingByWorkspaceKey.clear();

    // The old shutdown logic only disposed clients synchronously; the lower-level process
    // tree's SIGKILL depended on an unref timer, so after the host exited the timer never
    // ran and orvlet-cli remained as an orphan process. Here the host waits for each
    // workspace's agent process tree to complete graceful + forced cleanup.
    this.disposeAllInFlight = Promise.all(
      managedProcesses.map((managed) => this.cleanupManagedProcessForShutdown(managed)),
    ).then(() => undefined);
    try {
      await this.disposeAllInFlight;
    } finally {
      this.disposeAllInFlight = undefined;
    }
  }
}
