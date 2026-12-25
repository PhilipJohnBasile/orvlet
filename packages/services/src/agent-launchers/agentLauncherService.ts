// Local Host implementation of IAgentLauncherService (specs/agent-launchers.md). Asynchronous I/O
// only. Detection never executes anything; launches run in a terminal tab of this Host; Set up
// writes only Orvlet's own entry with a backup; Check runs the agent once in an empty folder under
// the parent-death watchdog.
import { randomUUID } from "node:crypto";
import { mkdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { isLocalNetworkProviderBaseUrl } from "@orvlet/provider";
import {
  AGENT_LAUNCHER_TARGETS,
  agentLauncherProtocolError,
  agentLauncherRequestSchema,
  displayLauncherCommand,
  getAgentLauncherTarget,
  isOrvletEngineAgentLauncherEndpoint,
  normalizeAgentLauncherEndpoint,
  type AgentLauncherCheckRecord,
  type AgentLauncherListItem,
  type AgentLauncherListResult,
  type AgentLauncherRequest,
  type AgentLauncherSetupRecord,
  type AgentLauncherTarget,
  type NormalizedAgentLauncherEndpoint,
} from "@orvlet/shared/agent-launchers";
import type { OrvletAgentKeySummary } from "@orvlet/shared/orvlet-engine-agent-keys";
import {
  TERMINAL_AGENT_TARGETS,
  getTerminalAgentTarget,
  type TerminalAgentListItem,
} from "@orvlet/shared/agent-launcher-extras";
import { buildExternalAgentEnv } from "@orvlet/shared/external-agents";
import { findExecutableOnPath } from "@orvlet/shared/external-agents-node";
import { atomicWritePrivateTextFile } from "@orvlet/shared/node";
import { isRemoteWorkspaceIdentity } from "@orvlet/shared";
import type { TerminalProgramLaunch } from "#src/terminal/terminal.js";
import { getOrvletDataRootDir } from "#src/paths.js";
import {
  agentLauncherSetupPath,
  errorMessage,
  hasMatchingSetup,
  isObject,
  readOptionalText,
  runOnce,
} from "./agentLauncherFiles.js";
import { createAgentLauncherMeasureProxy } from "./agentLauncherMeasureProxy.js";
import { estimateTokensFromCharacters, pickMeasurement, type AgentPromptMeasurement } from "@orvlet/shared/agent-prompt-fit";
import { createAgentLauncherCheckRunner } from "./agentLauncherCheckRunner.js";
import {
  createAgentLauncherEngineAccess,
  type AgentLauncherEngineAccess,
} from "./agentLauncherEngineAccess.js";
import { buildLaunchCommandWithHarnessFolders, usesOrvletHarnessFolders } from "./agentLauncherHarnessFiles.js";
import { createAgentLauncherSetupController } from "./agentLauncherSetupController.js";
import type { IAgentLauncherService } from "./agentLaunchers.js";

export const AGENT_LAUNCH_TTL_MS = 60_000;
/** Where agents keep their configuration when not in the default folder (see agentLauncherSetupPath). */
const AGENT_CONFIG_DIR_ENV_NAMES = ["CODEX_HOME", "PI_CODING_AGENT_DIR", "HERMES_HOME", "XDG_CONFIG_HOME"];
export { AGENT_LAUNCHER_CHECK_TIMEOUT_MS } from "./agentLauncherCheckRunner.js";

export interface AgentLauncherServiceOptions {
  /** Environment used for PATH lookup, the agents' HOME and the launch base (default process.env). */
  env?: () => NodeJS.ProcessEnv;
  /** `~/.orvlet/agent-launchers` by default. */
  stateDir?: string;
  isLocalNetworkUrl?: (url: string) => boolean;
  /** Main's private Local Host bridge. A raw key is returned only for a launch or an applied setup. */
  orvletEngine?: AgentLauncherEngineAccess;
  createId?: () => string;
  now?: () => number;
  checkTimeoutMs?: number;
  launchTtlMs?: number;
  logger?: { info(message: string, details?: Record<string, unknown>): void; warn(message: string, details?: Record<string, unknown>): void };
}

export type { AgentLauncherEngineAccess, AgentLauncherEngineCredential } from "./agentLauncherEngineAccess.js";

interface PendingLaunch {
  launch: TerminalProgramLaunch;
  timer: ReturnType<typeof setTimeout>;
  /** Closes the first-launch measurement proxy if the launch is never taken. */
  onDiscard?: () => void;
}

interface StateFile<T> {
  version: 1;
  entries: T[];
}

export type AgentLauncherServiceImpl = IAgentLauncherService & {
  /** Terminal service port: the prepared launch of an id, taken once. */
  takeLaunch(launchId: string): TerminalProgramLaunch | null;
  /**
   * Host only (never the renderer RPC): a coding agent restored after a restart, with its resume
   * arguments from the agent's resume adapter and the restored pane's prelude
   * (specs/agent-pane-restart-restore.md).
   */
  prepareRestoredTerminalAgentLaunch(input: {
    agentId: string;
    cwd: string;
    workspaceIdentity?: string;
    args?: string[];
    prelude: string;
  }): Promise<{ launchId: string; title: string }>;
  disposeAll(): void;
};

export function createAgentLauncherService(options: AgentLauncherServiceOptions = {}): AgentLauncherServiceImpl {
  const env = () => options.env?.() ?? process.env;
  const stateDir = () => options.stateDir ?? join(getOrvletDataRootDir(), "agent-launchers");
  const setupsPath = () => join(stateDir(), "setups.json");
  const checksPath = () => join(stateDir(), "checks.json");
  const promptFitPath = () => join(stateDir(), "prompt-fit.json");
  const isLocal = options.isLocalNetworkUrl ?? ((url: string) => isLocalNetworkProviderBaseUrl(url));
  const createId = options.createId ?? (() => randomUUID());
  const now = options.now ?? (() => Date.now());
  const launches = new Map<string, PendingLaunch>();
  const closeLaunchProxies = new Set<() => void>();
  const log = options.logger;
  const engineAccess = createAgentLauncherEngineAccess(options.orvletEngine, isLocal);

  async function readState<T>(path: string): Promise<T[]> {
    const text = await readOptionalText(path);
    if (text === null) return [];
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error(`${path} is not valid JSON; fix or remove it first.`);
    }
    if (!isObject(parsed) || parsed.version !== 1 || !Array.isArray(parsed.entries)) {
      throw new Error(`${path} is not a valid agent launcher file; fix or remove it first.`);
    }
    return parsed.entries as T[];
  }

  async function writeState<T>(path: string, entries: T[]): Promise<void> {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const file: StateFile<T> = { version: 1, entries };
    await atomicWritePrivateTextFile(path, `${JSON.stringify(file, null, 2)}\n`);
  }

  function resolveRequest(raw: AgentLauncherRequest): {
    target: AgentLauncherTarget;
    endpoint: AgentLauncherRequest["endpoint"];
    model: string;
    request: AgentLauncherRequest;
  } {
    const parsed = agentLauncherRequestSchema.safeParse(raw);
    if (!parsed.success) throw new Error("The launcher request is not valid.");
    const request = parsed.data;
    const target = getAgentLauncherTarget(request.targetId);
    if (!target) throw new Error("Unknown agent.");
    const endpoint = request.endpoint;
    const protocolError = agentLauncherProtocolError(target, endpoint.protocol);
    if (protocolError) throw new Error(protocolError);
    return { target, endpoint, model: request.model, request };
  }

  function normalizedEndpoint(endpoint: AgentLauncherRequest["endpoint"]): NormalizedAgentLauncherEndpoint {
    if (isOrvletEngineAgentLauncherEndpoint(endpoint)) {
      throw new Error("Choose the Orvlet Engine through its built-in launcher source.");
    }
    return normalizeAgentLauncherEndpoint(endpoint, isLocal);
  }

  const setupController = createAgentLauncherSetupController({
    env,
    stateDir,
    setupsPath,
    now,
    readState,
    writeState,
    resolveRequest,
    normalizedEndpoint,
    engineAccess,
    agentKeyAccess: options.orvletEngine,
    logger: log,
  });

  /** The installed agent's own `--version` output (first line, at most 80 characters), or "unknown". */
  const versionCache = new Map<string, string>();
  async function readAgentVersion(executable: string): Promise<string> {
    const cached = versionCache.get(executable);
    if (cached !== undefined) return cached;
    const version = await readAgentVersionUncached(executable);
    versionCache.set(executable, version);
    return version;
  }
  async function readAgentVersionUncached(executable: string): Promise<string> {
    try {
      const result = await runOnce(executable, ["--version"], tmpdir(), launchEnv({}), 8_000);
      // A tool may print a warning before its version (Codex does in a fresh HOME): prefer the first line with a version number.
      const lines = result.output.split(/\r?\n/u).map((entry) => entry.trim()).filter((entry) => entry.length > 0);
      const line = lines.find((entry) => /\d+\.\d+\.\d+/u.test(entry) && !/^warning/iu.test(entry)) ?? lines[0];
      return result.exitCode === 0 && line ? line.slice(0, 80) : "unknown";
    } catch {
      return "unknown";
    }
  }

  /**
   * Stores the startup prompt size of an agent version. `promptTokens` is the model server's own count for the real request
   * (its tokenizer, chat template applied); without it the size is characters / 3.6 and says so. The Check sentence is
   * taken off either way (it is a fixed short sentence, so its estimate is within a few tokens).
   */
  async function recordPromptMeasurement(agentId: string, executable: string, characters: number, challengePromptLength: number, promptTokens?: number | null): Promise<void> {
    const challengeTokens = challengePromptLength > 0 ? estimateTokensFromCharacters(challengePromptLength) : 0;
    const counted = typeof promptTokens === "number" && promptTokens > 0;
    const tokens = counted ? Math.max(1, promptTokens - challengeTokens) : estimateTokensFromCharacters(Math.max(1, characters - challengePromptLength));
    const source = counted ? "model-tokenizer" as const : "estimate" as const;
    const agentVersion = await readAgentVersion(executable);
    const existing = await readState<AgentPromptMeasurement>(promptFitPath()).catch(() => [] as AgentPromptMeasurement[]);
    const next = existing.filter((entry) => !(entry.agentId === agentId && entry.agentVersion === agentVersion));
    next.push({ agentId, agentVersion, tokens, measuredAt: now(), source });
    await writeState(promptFitPath(), next.slice(-50));
  }

  async function requireInstalled(target: AgentLauncherTarget): Promise<string> {
    const path = await findExecutableOnPath(target.command, env());
    if (!path) throw new Error(`${target.title} is not installed on this computer. ${target.installHint}`);
    return path;
  }

  async function requireSetupIfNeeded(target: AgentLauncherTarget, endpoint: NormalizedAgentLauncherEndpoint, model: string) {
    if (!target.launchNeedsSetup || !target.setup) return;
    const path = agentLauncherSetupPath(target.setup, env());
    const text = await readOptionalText(path);
    if (!hasMatchingSetup(target.setup, text, endpoint, model)) {
      throw new Error(`Set up ${target.title} for this endpoint and model first.`);
    }
  }

  async function requireLocalFolder(cwd: unknown, workspaceIdentity: string | undefined): Promise<void> {
    // Fail closed: anything that looks like a remote identity is not a local project.
    if (workspaceIdentity && (workspaceIdentity.trim().startsWith("remote:") || isRemoteWorkspaceIdentity(workspaceIdentity))) {
      throw new Error("Launching another agent needs a local project.");
    }
    if (typeof cwd !== "string" || !isAbsolute(cwd)) throw new Error("Launching another agent needs a local project.");
    const folder = await stat(cwd).catch(() => null);
    if (!folder?.isDirectory()) throw new Error(`The folder ${cwd} does not exist.`);
  }

  function launchEnv(extra: Record<string, string>): Record<string, string> {
    // The agents' own config-folder variables go through, so a launch reads the file Set up wrote.
    return { ...buildExternalAgentEnv(env(), AGENT_CONFIG_DIR_ENV_NAMES), TERM: "xterm-256color", ...extra };
  }

  const checkRunner = createAgentLauncherCheckRunner({
    env,
    checksPath,
    now,
    readState,
    writeState,
    resolveRequest,
    normalizedEndpoint,
    engineAccess,
    requireInstalled,
    requireSetupIfNeeded,
    launchEnv,
    recordPromptMeasurement,
    checkTimeoutMs: options.checkTimeoutMs,
    logger: log,
  });

  /** A coding agent in a terminal tab; `args` only from the Host's own resume adapters (specs/agent-pane-restart-restore.md). */
  async function prepareTerminalAgent(agentId: string, cwd: string, workspaceIdentity: string | undefined, args: string[], prelude?: string) {
    await requireLocalFolder(cwd, workspaceIdentity);
    const target = getTerminalAgentTarget(agentId);
    if (!target) throw new Error("Unknown agent.");
    const executable = await findExecutableOnPath(target.command, env());
    if (!executable) throw new Error(`${target.title} is not installed on this computer. ${target.installHint}`);
    const launchId = createId();
    const restored = prelude !== undefined;
    const launch: TerminalProgramLaunch = {
      file: executable,
      args: [...args],
      cwd,
      env: launchEnv({}),
      label: target.title,
      agentId: target.id,
      ...(restored ? { prelude } : {}),
      onStarted: () => log?.info("[agent-launchers] terminal agent started", { agentId: target.id, restored, resumed: args.length > 0 }),
      onExit: (exitCode) => log?.info("[agent-launchers] terminal agent ended", { agentId: target.id, exitCode }),
    };
    const timer = setTimeout(() => launches.delete(launchId), options.launchTtlMs ?? AGENT_LAUNCH_TTL_MS);
    timer.unref?.();
    launches.set(launchId, { launch, timer });
    return { launchId, target, executable };
  }

  const service: AgentLauncherServiceImpl = {
    async list(): Promise<AgentLauncherListResult> {
      let stateError: string | undefined;
      const setups = await readState<AgentLauncherSetupRecord>(setupsPath()).catch((error: unknown) => {
        stateError = errorMessage(error);
        return [] as AgentLauncherSetupRecord[];
      });
      const checks = await readState<AgentLauncherCheckRecord>(checksPath()).catch((error: unknown) => {
        stateError = errorMessage(error);
        return [] as AgentLauncherCheckRecord[];
      });
      const measurements = await readState<AgentPromptMeasurement>(promptFitPath()).catch(() => [] as AgentPromptMeasurement[]);
      const agentKeys = options.orvletEngine
        ? await options.orvletEngine.agentLauncherKeys().catch((error: unknown) => {
            stateError ??= errorMessage(error);
            return [] as OrvletAgentKeySummary[];
          })
        : [];
      const targets: AgentLauncherListItem[] = [];
      for (const target of AGENT_LAUNCHER_TARGETS) {
        const path = await findExecutableOnPath(target.command, env());
        const setup = setups.find((entry) => entry.targetId === target.id);
        const measured = pickMeasurement(measurements, target.id, path ? await readAgentVersion(path) : null);
        targets.push({
          id: target.id,
          title: target.title,
          summary: target.summary,
          installed: path !== null,
          ...(path ? { path } : {}),
          installHint: target.installHint,
          protocols: [...target.protocols],
          launchNeedsSetup: target.launchNeedsSetup,
          checkable: target.checkable,
          ...(target.setup ? { setupPath: agentLauncherSetupPath(target.setup, env()) } : {}),
          ...(setup ? { setup } : {}),
          ...(measured ? { promptMeasurement: { agentVersion: measured.agentVersion, tokens: measured.tokens, measuredAt: measured.measuredAt, ...(measured.source ? { source: measured.source } : {}) } } : {}),
        });
      }
      return { targets, checks, agentKeys, ...(stateError ? { stateError } : {}) };
    },

    async listTerminalAgents() {
      const items: TerminalAgentListItem[] = [];
      for (const target of TERMINAL_AGENT_TARGETS) {
        const path = await findExecutableOnPath(target.command, env());
        items.push({ ...target, installed: path !== null, ...(path ? { path } : {}) });
      }
      return items;
    },

    async prepareRestoredTerminalAgentLaunch({ agentId, cwd, workspaceIdentity, args, prelude }) {
      const { launchId, target } = await prepareTerminalAgent(agentId, cwd, workspaceIdentity, args ?? [], prelude);
      return { launchId, title: target.title };
    },

    async prepareTerminalAgentLaunch({ agentId, cwd, workspaceIdentity }) {
      const { launchId, target, executable } = await prepareTerminalAgent(agentId, cwd, workspaceIdentity, []);
      return {
        launchId,
        title: target.title,
        cwd,
        commandLine: displayLauncherCommand({ command: executable, args: [], env: {} }),
        env: {},
      };
    },

    async prepareLaunch({ request, cwd, workspaceIdentity }) {
      await requireLocalFolder(cwd, workspaceIdentity);
      const { target, endpoint: requestedEndpoint, model } = resolveRequest(request);
      const isEngine = isOrvletEngineAgentLauncherEndpoint(requestedEndpoint);
      const credential = isEngine
        ? await engineAccess.credential({ targetId: target.id, model, protocol: requestedEndpoint.protocol }, "launch")
        : undefined;
      const realEndpoint = credential?.endpoint ?? normalizedEndpoint(requestedEndpoint);
      const apiKey = credential?.key;
      const executable = await requireInstalled(target);
      if (!usesOrvletHarnessFolders(target.id)) await requireSetupIfNeeded(target, realEndpoint, model);
      // Row 3081: Claude Code gets a 128K context when the model supports it and no smaller one is pinned.
      const context = isEngine ? await engineAccess.launchContext({ targetId: target.id, model, pinnedContext: request.contextTokens ?? null }) : {};
      // Row 3081: the first launch of an agent version is measured while it runs, through a transparent loopback forwarder.
      let measureProxy: Awaited<ReturnType<typeof createAgentLauncherMeasureProxy>> | undefined;
      const closeProxy = () => {
        if (closeLaunchProxies.delete(closeProxy)) void measureProxy?.close().catch(() => undefined);
      };
      if (!target.launchNeedsSetup || usesOrvletHarnessFolders(target.id)) {
        const version = await readAgentVersion(executable);
        const known = pickMeasurement(await readState<AgentPromptMeasurement>(promptFitPath()).catch(() => [] as AgentPromptMeasurement[]), target.id, version);
        if (!known || known.source !== "model-tokenizer") {
          measureProxy = await createAgentLauncherMeasureProxy({
            endpoint: realEndpoint,
            onClosed: () => { closeLaunchProxies.delete(closeProxy); },
            onMeasured: (measured) => {
              void recordPromptMeasurement(target.id, executable, measured.characters, 0, measured.promptTokens).catch((error: unknown) =>
                log?.warn("[agent-launchers] launch prompt size not recorded", { targetId: target.id, error: errorMessage(error) }));
            },
          }).catch((error: unknown) => {
            log?.warn("[agent-launchers] launch measurement unavailable; launching without it", { targetId: target.id, error: errorMessage(error) });
            return undefined;
          });
        }
      }
      const endpoint = measureProxy?.endpoint ?? realEndpoint;
      if (measureProxy) closeLaunchProxies.add(closeProxy);
      const command = await buildLaunchCommandWithHarnessFolders({ base: stateDir(), target, endpoint, model, ...(apiKey ? { apiKey } : {}) }).catch((error: unknown) => { closeProxy(); throw error; });
      const safeCommand = engineAccess.redactCommand(command, apiKey);
      const launchId = createId();
      const title = `${target.title} · ${model}`;
      const launch: TerminalProgramLaunch = {
        file: executable,
        args: command.args,
        cwd,
        env: launchEnv(command.env),
        label: title,
        agentId: target.id,
        onStarted: () => log?.info("[agent-launchers] launched", { targetId: target.id, protocol: endpoint.protocol }),
        onExit: (exitCode) => { closeProxy(); log?.info("[agent-launchers] launch ended", { targetId: target.id, exitCode }); },
      };
      const timer = setTimeout(() => { launches.delete(launchId); closeProxy(); }, options.launchTtlMs ?? AGENT_LAUNCH_TTL_MS);
      timer.unref?.();
      launches.set(launchId, { launch, timer, onDiscard: closeProxy });
      return {
        launchId, title, cwd, commandLine: displayLauncherCommand({ ...safeCommand, command: executable }), env: safeCommand.env,
        ...(context.contextTokens ? { contextTokens: context.contextTokens } : {}),
        ...(context.note ? { contextNote: context.note } : {}),
        ...(measureProxy ? { measuringPromptFit: true } : {}),
      };
    },

    takeLaunch(launchId) {
      const pending = launches.get(launchId);
      if (!pending) return null;
      launches.delete(launchId);
      clearTimeout(pending.timer);
      return pending.launch;
    },

    previewSetup: setupController.previewSetup,

    applySetup: setupController.applySetup,

    restoreSetup: setupController.restoreSetup,

    check: checkRunner.check,

    async copyEngineAgentKey(id) {
      return await engineAccess.requireEngine().agentLauncherKeyCopy(id);
    },

    async revokeEngineAgentKey(id) {
      await engineAccess.requireEngine().agentLauncherKeyRevoke(id);
    },

    disposeAll() {
      for (const pending of launches.values()) { clearTimeout(pending.timer); pending.onDiscard?.(); }
      launches.clear();
      for (const closeProxy of closeLaunchProxies) closeProxy();
    },
  };
  return service;
}
export { agentLauncherSetupPath, hasMatchingSetup } from "./agentLauncherFiles.js";
