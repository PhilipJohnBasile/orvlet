import { createTaskProcessMonitor } from "./taskProcessMonitor.js";
import { findTerminalShellProfile } from "@orvlet/shared/terminal-shell-profiles";
import { readForegroundProcess, terminateLocalPtyProcessTree } from "./foregroundProcess.js";
import {
  detectInstalledShells,
  resolveInteractiveShell,
  validateCustomShellExecutable,
} from "./interactiveShellResolver.js";
import { discoverLocalServers, stopLocalServer, type LocalServerList } from "./localServerDiscovery.js";
import { readKittyGraphicsFile, type KittyFileRequest, type KittyFileResult } from "./kittyGraphicsFile.js";
import { sanitizeTerminalTitle } from "@orvlet/shared/terminal-insertion";
import {
  type Osc52ConsentRequest,
  type Osc52ConsentVerdict,
} from "./terminalReplySecurity.js";
import { createPersistedOsc52HostConsentStore } from "./osc52HostConsentPersistence.js";
import { createWorktreeProcessPermit } from "../git/worktreeParkingAdmission.js";
import type { WorktreeParkingUseAdmission } from "@orvlet/shared";
/* eslint-disable max-lines -- The integrated terminal keeps its local and background (terminal host) backends behind one service contract. */
import { accessSync, chmodSync, constants, existsSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, userInfo } from "node:os";
import { fileURLToPath } from "node:url";
import { delimiter, dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
  USER_TERMINAL_READ_MAX_CHARS,
  USER_TERMINAL_READ_MAX_LINES,
  type OrvletUserTerminalReadResponse,
} from "@orvlet/shared";
import { Emitter, type Event } from "@orvlet/rpc";
import { randomBytes, randomUUID } from "node:crypto";
import {
  shellIntegrationLaunch,
  shellIntegrationShellFor,
  type TerminalShellIntegrationInfo,
} from "@orvlet/shared/terminal-shell-integration";
import { ensureShellIntegrationFiles } from "./terminalShellIntegrationFiles.js";
import { findNodePtySpawnHelperBeside } from "./nodePtySpawnHelperPath.js";
import type { IPty } from "node-pty";
import type { ISettingService } from "../setting/setting.js";
import {
  scrubOsc7577TokenEnv,
  type Osc7577ResumePayload,
} from "@orvlet/shared/cli-and-ops/terminal-osc7577-and-notices";
import { createOsc7577StreamInterceptor } from "./osc7577StreamInterceptor.js";
import type {
  ITerminalService,
  TerminalOsc7577ResumeEvent,
  TerminalProgramLaunch,
} from "./terminal.js";
import { importTerminalSettings } from "./terminalSettingsImport.js";
import { createAgentPaneRestoreStore, findAgentSessionId, type AgentPaneRestoreStore } from "./agentPaneRestore.js";
import { createHibernatedAgentStore } from "./hibernatedAgentStore.js";
import { AGENT_PANE_RESTORE_SCROLLBACK_CHARS, agentPaneRestorePrelude, agentResumeArgs, type AgentPaneRestoreRecord } from "@orvlet/shared/agent-pane-restore";
import { hibernatableAgentId, hibernationWakePrelude, type AgentHibernationOutcome, type AgentWakeOutcome, type HibernatedAgentPane, type PreparedAgentWake } from "@orvlet/shared/terminal-hibernation";
import { resolveTerminalFontProfile } from "./terminalProfile.js";
import { TerminalOutputBuffer, tailTerminalLines } from "./terminalOutputBuffer.js";
import { TmuxControlClient, type TmuxControlSnapshot } from "./tmuxControlClient.js";
import { terminalReplayText } from "@orvlet/shared";
import { TERMINAL_REPLAY_DEBOUNCE_MS, createTerminalReplayStore, type TerminalReplayStore } from "./terminalReplayStore.js";
import { registerMemoryDiagnosticsProvider } from "#src/memoryDiagnostics.js";
import { createServiceLogger } from "#src/logger/serviceLogger.js";
import {
  connectOrStartTerminalHost,
  endTerminalHost,
  probeTerminalHostDetailed,
  probeTerminalHostForAdmission,
  type TerminalHostClient,
  type TerminalHostLauncher,
} from "./terminalHost/terminalHostClient.js";
import {
  captureInterruptedTerminalSnapshot,
  type InterruptedTerminalSnapshot,
} from "./interruptedTerminalSnapshot-v153-row-1230.js";

const require = createRequire(import.meta.url);
type NodePtyModule = typeof import("node-pty");

let hasEnsuredNodePtyHelper = false;
let nodePtyModulePromise: Promise<NodePtyModule> | null = null;

async function loadNodePtyModule(): Promise<NodePtyModule> {
  if (!nodePtyModulePromise) {
    nodePtyModulePromise = import("node-pty").catch((error: unknown) => {
      nodePtyModulePromise = null;
      const message = error instanceof Error ? error.message : String(error);
      // remote server All the services will be created first, first here import node-pty,
      // As long as the current platform is missing pty.node, The service will crash directly in the registration phase and the entire remote connection link will fail.
      // After a delay in charging, server You can first complete a handheld and then expose it only when the terminal is actually created terminal Cannot initialise Evolution’s mail component.
      throw new Error(`node-pty is unavailable in this runtime: ${message}`);
    }) as Promise<NodePtyModule>;
  }

  return nodePtyModulePromise;
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isExecutable(command: string): boolean {
  try {
    if (/[\\/]/.test(command)) {
      accessSync(command, constants.X_OK);
      return true;
    }

    const pathEnv = process.env.PATH;
    if (!pathEnv) return false;

    return pathEnv.split(delimiter).some((dir) => {
      if (!dir) return false;
      try {
        accessSync(join(dir, command), constants.X_OK);
        return true;
      } catch {
        return false;
      }
    });
  } catch {
    return false;
  }
}

function isUsableDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function resolveNodePtySpawnHelperPath(): string | null {
  if (process.platform !== "darwin") return null;

  try {
    const utils = require("node-pty/lib/utils") as {
      loadNativeModule(name: string): { dir: string };
    };
    const native = utils.loadNativeModule("pty");
    const unixTerminalPath = require.resolve("node-pty/lib/unixTerminal.js");

    let helperPath = resolve(dirname(unixTerminalPath), `${native.dir}/spawn-helper`);
    helperPath = helperPath.replace("app.asar", "app.asar.unpacked");
    helperPath = helperPath.replace("node_modules.asar", "node_modules.asar.unpacked");
    return helperPath;
  } catch {
    // The single-file remote server bundles node-pty and has no node_modules to resolve.
    return findNodePtySpawnHelperBeside(dirname(fileURLToPath(import.meta.url)));
  }
}

function ensureNodePtySpawnHelperExecutable(): void {
  if (hasEnsuredNodePtyHelper || process.platform !== "darwin") return;

  const helperPath = resolveNodePtySpawnHelperPath();
  if (!helperPath) return;

  try {
    accessSync(helperPath, constants.X_OK);
    hasEnsuredNodePtyHelper = true;
  } catch {
    if (helperPath.includes(".asar.unpacked/") || helperPath.includes(".app/Contents/")) {
      throw new Error("The installed terminal helper cannot run. Reinstall Orvlet from a verified disk image.");
    }
    // A development or remote dependency may have lost its execute bit.
    if (!existsSync(helperPath)) return;
    chmodSync(helperPath, 0o755);
    accessSync(helperPath, constants.X_OK);
    hasEnsuredNodePtyHelper = true;
  }
}

function isUtf8Locale(value: string | undefined): boolean {
  return /utf-?8/i.test(value ?? "");
}

function isMissingOrCLocale(value: string | undefined): boolean {
  const normalized = (value ?? "").trim().toUpperCase();
  return normalized === "" || normalized === "C" || normalized === "POSIX";
}

const DARWIN_GUI_FALLBACK_PATHS = [
  "/opt/homebrew/bin",
  "/opt/homebrew/sbin",
  "/usr/local/bin",
  "/usr/local/sbin",
  "/usr/bin",
  "/bin",
  "/usr/sbin",
  "/sbin",
] as const;

function mergePathEntries(entries: readonly (string | undefined)[]): string {
  const seen = new Set<string>();
  const merged: string[] = [];

  for (const value of entries) {
    for (const entry of value?.split(delimiter) ?? []) {
      const trimmed = entry.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      merged.push(trimmed);
    }
  }

  return merged.join(delimiter);
}

function resolveDarwinTerminalPath(env: NodeJS.ProcessEnv): string {
  return mergePathEntries([env.PATH, ...DARWIN_GUI_FALLBACK_PATHS]);
}

function resolveFallbackUtf8Locale(env: NodeJS.ProcessEnv): string {
  const inheritedUtf8Locale = [env.LC_ALL, env.LC_CTYPE, env.LANG].find(isUtf8Locale);
  if (inheritedUtf8Locale) return inheritedUtf8Locale;

  return process.platform === "darwin" ? "en_US.UTF-8" : "C.UTF-8";
}

/** The account name for the process uid (the passwd entry), or undefined when unavailable. */
export function resolveAccountUsername(): string | undefined {
  try {
    const username = userInfo().username.trim();
    return username.length > 0 ? username : undefined;
  } catch {
    return undefined;
  }
}

// Variables that only describe whatever launched Orvlet, never the shell about to start.
const LAUNCHER_ENV_NAMES = new Set(["TMUX", "FORCE_COLOR", "CLICOLOR_FORCE"]);
function isLauncherEnvName(name: string): boolean {
  return LAUNCHER_ENV_NAMES.has(name) || name.startsWith("ITERM_") || name.startsWith("VSCODE_");
}

export function resolveTerminalEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const nextEnv = { ...env };

  // The shell belongs to the account running Orvlet (row 2206): USER and LOGNAME come from the
  // uid's account record, never from the launcher's environment, and launcher-only variables
  // (a tmux socket, an editor's injection, color forcing) are dropped so programs inside the
  // terminal are not misled about where they run.
  if (process.platform !== "win32") {
    const accountUsername = resolveAccountUsername();
    if (accountUsername) {
      nextEnv.USER = accountUsername;
      nextEnv.LOGNAME = accountUsername;
    }
  }
  for (const name of Object.keys(nextEnv)) {
    if (isLauncherEnvName(name)) delete nextEnv[name];
  }
  const fallbackLocale = resolveFallbackUtf8Locale(env);

  // macOS from Dock/Finder/Registration starts Electron The father’s process usually takes /usr/bin:/bin:/usr/sbin:/sbin,
  // Even missing PATH; Inbound terminal although the login is opened shell, but zsh/bash We will inherit this short PATH,
  // causes ls Other than npm/node/pnpm The common command cannot be found, some users profile Not refined.
  // It is only transmitted terminal in the environment Homebrew With the system path, not changing the whole process.env, and keep users in order.
  if (process.platform === "darwin") {
    nextEnv.PATH = resolveDarwinTerminalPath(env);
  }

  // runtime Registered shell Environmental collection will be used TERM=dumb / CI=1 to avoid profile Screenshots enter the interaction branch,
  // But true terminal panel It must be started as an interactive terminal, otherwise starship, p10k, Color capability testing and so on will be reduced to unstyle output.
  nextEnv.TERM = "xterm-256color";
  nextEnv.COLORTERM = nextEnv.COLORTERM?.trim() || "truecolor";
  if (nextEnv.CI === "1" && env.TERM === "dumb") {
    delete nextEnv.CI;
  }

  // Electron from GUI when the start host process Possibly not registered shell of UTF-8 locale,
  // The child shell will fall C/POSIX locale, The Chinese route will be zsh/bash Showing to \M-^ This type of conversion code.
  // Only here locale Lack of or clearly C/POSIX Time to Repeat UTF-8, Keep the user configured UTF-8 locale.
  if (isMissingOrCLocale(nextEnv.LANG)) {
    nextEnv.LANG = fallbackLocale;
  }
  if (isMissingOrCLocale(nextEnv.LC_CTYPE)) {
    nextEnv.LC_CTYPE = fallbackLocale;
  }
  if (nextEnv.LC_ALL !== undefined && isMissingOrCLocale(nextEnv.LC_ALL)) {
    nextEnv.LC_ALL = fallbackLocale;
  }

  return nextEnv;
}

/**
 * Row 3198: fish 4 asks the terminal several questions at start-up and waits for the answers. Orvlet's terminal
 * does not answer them all, so fish starts with its `no-query-term` feature, which skips the queries. Other shells
 * keep their arguments.
 */
export function fishStartupArgs(shell: string, args: readonly string[]): string[] {
  const name = shell.split(/[\\/]/u).pop()?.toLowerCase().replace(/\.exe$/u, "");
  if (name !== "fish") return [...args];
  return ["-C", "set -g fish_features $fish_features no-query-term", ...args];
}

function spawnTerminalProcess(params: {
  nodePty: NodePtyModule;
  shell: string;
  args: string[];
  cols: number;
  rows: number;
  cwd: string;
  env: NodeJS.ProcessEnv;
}): IPty {
  const { nodePty, shell, args, cols, rows, cwd, env } = params;
  // Row #3401: scrub OSC7577_TOKEN from every local child PTY environment before spawn.
  const sanitizedEnv = scrubOsc7577TokenEnv(env);

  return nodePty.spawn(shell, fishStartupArgs(shell, args), {
    name: "xterm-256color",
    cols,
    rows,
    cwd,
    env: sanitizedEnv,
    encoding: "utf8",
  });
}

function resolveTerminalCwd(cwd?: string): string {
  // The workspace directory may have been deleted, moved or passed on to the startup as an invalid path.
  // Take this before cwd Transmitted to node-pty, The same will be spawn The phase fails.
  // First use the entry directory, when not available to return HOME / The system home / The root directory ensures that the terminal can be pulled up.
  const candidates = [cwd, process.env.HOME, homedir(), "/"];

  for (const candidate of candidates) {
    if (candidate && isUsableDirectory(candidate)) return candidate;
  }

  throw new Error("No usable working directory found for terminal startup");
}

/** Output that arrives before the renderer subscribes is kept for its first subscriber (spec: "Reattaching"). */
const PENDING_OUTPUT_LIMIT_CHARS = 1024 * 1024;

interface BufferedDataChannel {
  emitter: Emitter<string>;
  /**
   * Every chunk as it arrives, for in-Host observers (Herd status). Observers never receive or
   * consume the startup buffer and do not count as the terminal's subscriber, so the renderer that
   * subscribes later still gets the first prompt.
   */
  observers: Emitter<string>;
  deliver(data: string): void;
  hasListener(): boolean;
  /** True once a subscriber has come and gone, or a keeper peer detached before subscribing. */
  wasAbandoned(): boolean;
  /** Marks an unsubscribed channel as abandoned when the peer RPC connection closes. */
  markAbandoned(): void;
}

/** Events of a terminal id that no longer exists (see `onDynamicData` / `onDynamicExit`). */
const noTerminalData: Event<string> = () => ({ dispose: () => undefined });
const noTerminalOsc7577Resume: Event<Osc7577ResumePayload> = () => ({ dispose: () => undefined });
const endedTerminalExit: Event<number> = (listener) => {
  let active = true;
  queueMicrotask(() => {
    if (active) listener(1);
  });
  return {
    dispose: () => {
      active = false;
    },
  };
};

function createBufferedDataChannel(): BufferedDataChannel {
  let listening = false;
  let observed = false;
  let abandoned = false;
  let pending: string[] = [];
  let pendingChars = 0;
  const emitter: Emitter<string> = new Emitter<string>({
    onWillAddFirstListener: () => {
      listening = true;
      observed = true;
      abandoned = false;
      if (pending.length === 0) return;
      const buffered = pending.join("");
      pending = [];
      pendingChars = 0;
      // The Emitter adds the listener before this callback, so the flush reaches it.
      emitter.fire(buffered);
    },
    onDidRemoveLastListener: () => {
      listening = false;
      if (observed) abandoned = true;
    },
  });
  const observers = new Emitter<string>();
  return {
    emitter,
    observers,
    deliver(data) {
      observers.fire(data);
      if (listening) {
        emitter.fire(data);
        return;
      }
      pending.push(data);
      pendingChars += data.length;
      while (pendingChars > PENDING_OUTPUT_LIMIT_CHARS && pending.length > 1) {
        pendingChars -= pending.shift()!.length;
      }
    },
    hasListener: () => listening,
    wasAbandoned: () => abandoned && !listening,
    markAbandoned() {
      if (!listening) abandoned = true;
    },
  };
}

/** Mutable binding owned by one live local `IPty` so reclaiming rotates the service handle without re-binding node-pty listeners. */
interface LocalTerminalOwner {
  id: string;
  instance: TerminalInstance;
  keepAwakeHoldId?: string;
  exited?: boolean;
}

type TerminalBackend =
  | { kind: "local"; pty: IPty; owner: LocalTerminalOwner }
  | { kind: "host"; hostId: string; client: TerminalHostClient; readOnly?: boolean }
  /** A restored background terminal that had already exited: scrollback only. */
  | { kind: "ended" };

interface TerminalInstance {
  parkingLifetime?: ReturnType<typeof createWorktreeProcessPermit>;
  backend: TerminalBackend;
  workspaceKey: string;
  data: BufferedDataChannel;
  exitEmitter: Emitter<number>;
  /** Row #3401: validated OSC 7577 program-resume events intercepted on this terminal's PTY. */
  osc7577ResumeEmitter: Emitter<Osc7577ResumePayload>;
  latestOsc7577Resume?: Osc7577ResumePayload;
  /** Resolved start directory; decides which project the terminal belongs to (UserTerminalRead). */
  cwd: string;
  createdAt: number;
  /** Last write from the user (keys, paste); the most recently used terminal is read by default. */
  lastInputAt?: number;
  /** Recent output for UserTerminalRead (specs/interactive-terminals.md); memory only. */
  output: TerminalOutputBuffer;
  /** Current size, for rendering the screen the program drew (specs/herd.md). */
  size: { cols: number; rows: number };
  /** The process of a terminal kept in the terminal host (v3), for its foreground program. */
  hostPid?: number;
  /** Row 2696: the user's custom tab name for a local terminal (host terminals keep it in the host). */
  label?: string;
  /** Shell or profile label for reclaiming an in-process local PTY cleanly. */
  shell?: string;
  /** Shell integration metadata preserved across in-process local PTY reclaims. */
  shellIntegration?: TerminalShellIntegrationInfo;
  /** True for task-handoff PTYs so ordinary shell reattach never claims them. */
  isTaskHandoff?: boolean;
  /** Releases the matching task lease when a host-backed handoff exits while this Host is connected. */
  programExit?: (exitCode: number) => void;
  programExitCalled?: boolean;
}

/** Desktop Local Host only: where the terminal host lives and how to start it. */
export interface PersistentTerminalHostConfig {
  dir: string;
  launcher: TerminalHostLauncher;
  limits?: {
    idleMs?: number;
    emptyExitMs?: number;
    maxSessions?: number;
    maxAgentSessions?: number;
  };
}

export type TerminalServiceImpl = HostTerminalService;

/** The Host's own view of its terminals; `readUserTerminalOutput` is not part of the renderer RPC. */
export interface HostTerminalService extends ITerminalService {
  disposeAll(): Promise<void>;
  disposeAllAndWait(): Promise<void>;
  /** Marks all unsubscribed live in-process local PTYs as abandoned when a keeper peer detaches. */
  detachLocalClient(): void;
  readUserTerminalOutput(
    request: UserTerminalOutputRequest,
  ): Promise<OrvletUserTerminalReadResponse>;
  /** Herd status sampling (specs/herd.md): every open terminal with its recent raw output. */
  listPaneSnapshots(maxChars?: number): TerminalPaneSnapshot[];
  /**
   * Output of one terminal for in-Host observers. Unlike `onDynamicData`, it neither receives nor
   * consumes output buffered before the renderer subscribes (specs/persistent-terminals.md).
   */
  observeDynamicData(id: string): Event<string>;
  /** Redacted scrollback for one exact workspace identity key. */
  snapshotWorkspaceTerminalOutput(params: {
    workspaceKey: string;
  }): InterruptedTerminalSnapshot | null;
  /**
   * Task handoff programs still running in the terminal host (specs/terminal-handoff-after-quit.md):
   * non-secret identity and process only. Never starts a terminal host.
   */
  listDetachedHandoffs(): Promise<DetachedHandoffSessionInfo[]>;
  /** Ends one detached handoff program (only a session that carries handoff metadata). */
  stopDetachedHandoff(hostSessionId: string): Promise<void>;
  /** Main said the system is ending: refresh and write the agent pane restore records. */
  saveAgentPaneRestore(reason: "shutdown" | "quit"): Promise<void>;
}

export interface DetachedHandoffSessionInfo {
  hostSessionId: string;
  pid: number;
  workspaceKey: string;
  taskId: string;
  handoffId: string;
  createdAt: number;
}

export interface TerminalPaneSnapshot {
  terminalId: string;
  workspaceKey: string;
  cwd: string;
  createdAt: number;
  /** The shell or program process of a terminal in this Host; null for terminals in the terminal host. */
  pid: number | null;
  /** The tail of the raw output, control sequences included (for the terminal title). */
  raw: string;
  cols: number;
  rows: number;
}

export interface UserTerminalOutputRequest {
  /** The asking runtime's workspace folder; only terminals started inside it are visible. */
  workspacePath: string;
  terminalId?: string;
  maxLines: number;
}

function isInsideFolder(folder: string, path: string): boolean {
  const rel = relative(resolve(folder), resolve(path));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/**
 * The recent output of one of the project's terminals: the requested one, or the one the user
 * typed in last (specs/interactive-terminals.md, "Reading the user's terminal").
 */
export function readUserTerminalOutput(
  terminals: ReadonlyMap<
    string,
    Pick<TerminalInstance, "cwd" | "createdAt" | "lastInputAt" | "output">
  >,
  request: UserTerminalOutputRequest,
): OrvletUserTerminalReadResponse {
  const own = [...terminals.entries()]
    .filter(([, terminal]) => isInsideFolder(request.workspacePath, terminal.cwd))
    .sort(
      ([, left], [, right]) =>
        (right.lastInputAt ?? right.createdAt) - (left.lastInputAt ?? left.createdAt),
    );
  const summaries = own.slice(0, 50).map(([terminalId, terminal]) => ({
    terminalId,
    cwd: terminal.cwd,
    lastUsedAt: new Date(terminal.lastInputAt ?? terminal.createdAt).toISOString(),
  }));
  if (request.terminalId !== undefined && !own.some(([id]) => id === request.terminalId)) {
    return {
      ok: false,
      errorMessage: `No open terminal "${request.terminalId}" belongs to this project.`,
    };
  }
  const chosen =
    request.terminalId !== undefined ? own.find(([id]) => id === request.terminalId) : own[0];
  if (!chosen) return { ok: true, terminals: [], lines: [], truncated: false };
  const snapshot = chosen[1].output.snapshot();
  const tail = tailTerminalLines(
    snapshot.text,
    Math.min(request.maxLines, USER_TERMINAL_READ_MAX_LINES),
    USER_TERMINAL_READ_MAX_CHARS,
    snapshot.dropped,
  );
  return {
    ok: true,
    terminals: summaries,
    terminalId: chosen[0],
    lines: tail.lines,
    truncated: tail.truncated,
  };
}

const RESTORED_SCROLLBACK_PREFIX = "\u001b[0m";

/** The environment without the integration variables (bash in a background terminal). */
function withoutShellIntegrationEnv(
  env: NodeJS.ProcessEnv,
  integration: { env: Record<string, string> } | null,
): NodeJS.ProcessEnv {
  if (!integration) return env;
  const next = { ...env };
  for (const key of Object.keys(integration.env)) delete next[key];
  return next;
}

function toStringEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === "string") result[key] = value;
  }
  return result;
}

export function createTerminalService(dependencies: {
  parkingAdmission?: WorktreeParkingUseAdmission;
  settingService: ISettingService;
  persistentHost?: PersistentTerminalHostConfig;
  /** Terminal handoffs (specs/terminal-handoff.md): the launch of a handoff id, taken once. */
  takeHandoffLaunch?: (handoffId: string) => TerminalProgramLaunch | null;
  /** Folder for the shell integration scripts (specs/terminal-workbench.md); none disables it. */
  shellIntegrationDir?: string;
  /** Variables naming a local terminal's Herd pane (specs/herd.md, "Socket API"). */
  paneEnv?: (pane: { workspaceKey: string; terminalId: string }) => Record<string, string>;
  /** Row 2496: a tab of a prevent-sleep profile reports `true` while it runs (repeated hourly) and `false` when it ends. */
  keepAwake?: (holdId: string, active: boolean) => void;
  /** Row 3057: process ids of the agents and scripts this Host started (terminal shells are known here). */
  environmentRoots?: () => Promise<{ agent: number[]; script: number[] }> | { agent: number[]; script: number[] };
  /** Recorded output of ordinary terminals, shown above a fresh shell after a restart (specs/terminal-replay-modes.md). */
  replay?: { dir: string };
  /** Hibernation records shared by the UI and the Herd CLI (specs/terminal-agent-hibernation.md). */
  hibernatedAgents?: { filePath: string };
  /** Per-host SSH OSC 52 clipboard consent persistence (specs/dec-2026-audit-council-upgrades.md, row #3453). */
  osc52Consent?: { filePath: string };
  /** Row #3401: host callback invoked when a validated OSC 7577 resume payload is intercepted on a PTY. */
  onOsc7577Resume?: (event: TerminalOsc7577ResumeEvent) => void;
  /** Restore records of persistent coding-agent panes (specs/agent-pane-restart-restore.md). */
  agentPaneRestore?: {
    filePath: string;
    /** Prepares the agent launch for a restored pane (the agent launcher); throws when it cannot. */
    prepareLaunch(input: {
      agentId: string;
      cwd: string;
      workspaceIdentity?: string;
      args?: string[];
      prelude: string;
    }): Promise<{ launchId: string; title: string }>;
  };
}): TerminalServiceImpl {
  const terminals = new Map<string, TerminalInstance>();
  const processMonitor = createTaskProcessMonitor({
    terminals: () =>
      [...terminals.entries()].flatMap(([terminalId, terminal]) => {
        const shellPid = terminal.backend.kind === "local" ? terminal.backend.pty.pid : terminal.hostPid;
        return shellPid ? [{ terminalId, shellPid }] : [];
      }),
  });
  const hostIdToTerminalId = new Map<string, string>();
  // Row 2446: one control-mode attachment per id; its emitter carries layout and pane text to the UI.
  const tmuxControls = new Map<string, { client: TmuxControlClient; emitter: Emitter<TmuxControlSnapshot> }>();
  let nextTmuxControlId = 0;
  const hostParkingLifetimes = new Map<string, ReturnType<typeof createWorktreeProcessPermit>>();
  const earlyHostExits = new WeakMap<TerminalHostClient, Set<string>>();
  let nextId = 0;
  // Row 2496: the Mac stays awake while a prevent-sleep profile's tab runs. Main drops a hold that is not renewed
  // for six hours, so a live tab renews hourly; the exit handler releases it at once.
  const keepAwakeTimers = new Map<string, ReturnType<typeof setInterval>>();
  function holdKeepAwake(holdId: string): void {
    const report = dependencies.keepAwake;
    if (!report) return;
    report(holdId, true);
    const timer = setInterval(() => report(holdId, true), 60 * 60 * 1000);
    timer.unref?.();
    keepAwakeTimers.set(holdId, timer);
  }
  function releaseKeepAwake(holdId: string): void {
    const timer = keepAwakeTimers.get(holdId);
    if (!timer) return;
    clearInterval(timer);
    keepAwakeTimers.delete(holdId);
    dependencies.keepAwake?.(holdId, false);
  }
  const persistentHost = dependencies.persistentHost;
  let hostClient: TerminalHostClient | null = null;
  let hostClientPromise: Promise<TerminalHostClient> | null = null;
  let claimQueue: Promise<unknown> = Promise.resolve();
  // Replay of ordinary terminals (specs/terminal-replay-modes.md): the previous run's output is offered
  // to the first ordinary shells of a workspace; live ones are saved after output settles and at quit.
  const replayStore: TerminalReplayStore | null = dependencies.replay ? createTerminalReplayStore(dependencies.replay.dir) : null;
  const replayQueues = new Map<string, Promise<string[]>>();
  const replayTerminals = new Set<string>();
  const replayTimers = new Map<string, ReturnType<typeof setTimeout>>();
  async function readReplayEnabled(): Promise<boolean> {
    try {
      return (await dependencies.settingService.get()).terminalReplayAfterRestart !== false;
    } catch {
      return true;
    }
  }
  async function takeReplay(workspaceKey: string): Promise<string | undefined> {
    if (!replayStore || !(await readReplayEnabled())) return undefined;
    let queue = replayQueues.get(workspaceKey);
    if (!queue) {
      queue = replayStore.load(workspaceKey);
      replayQueues.set(workspaceKey, queue);
    }
    const entries = await queue;
    const recorded = entries.shift();
    // Mode switches are removed and a restart marker added here, only for this replay: a live
    // reattached shell keeps its modes, and an agent pane has its own notice.
    return recorded ? terminalReplayText(recorded) || undefined : undefined;
  }
  async function saveReplay(workspaceKey: string): Promise<void> {
    if (!replayStore) return;
    const raw = [...replayTerminals]
      .map((id) => terminals.get(id))
      .filter((terminal): terminal is TerminalInstance => terminal !== undefined && terminal.workspaceKey === workspaceKey)
      .sort((left, right) => left.createdAt - right.createdAt)
      .map((terminal) => terminal.output.snapshot().text);
    if (raw.length === 0) return;
    await replayStore.save(workspaceKey, raw).catch((error: unknown) => {
      logger.warn(undefined, "[terminal] saving the terminal replay failed", { error: getErrorMessage(error) });
    });
  }
  function scheduleReplaySave(workspaceKey: string): void {
    if (!replayStore || replayTimers.has(workspaceKey)) return;
    const timer = setTimeout(() => {
      replayTimers.delete(workspaceKey);
      void saveReplay(workspaceKey);
    }, TERMINAL_REPLAY_DEBOUNCE_MS);
    timer.unref?.();
    replayTimers.set(workspaceKey, timer);
  }
  const restoreConfig = dependencies.agentPaneRestore;
  const hibernatedStore = dependencies.hibernatedAgents
    ? createHibernatedAgentStore({
        filePath: dependencies.hibernatedAgents.filePath,
        onError: (message) => logger.warn(undefined, "[terminal] hibernated agent record", { message }),
      })
    : null;
  const osc52ConsentStore = createPersistedOsc52HostConsentStore({
    ...(dependencies.osc52Consent ? { filePath: dependencies.osc52Consent.filePath } : {}),
    onError: (message) => logger.warn(undefined, "[terminal] osc52 consent store", { message }),
  });
  const agentPaneRestore: AgentPaneRestoreStore | null = restoreConfig
    ? createAgentPaneRestoreStore({
        filePath: restoreConfig.filePath,
        readScrollback: (hostSessionId) => {
          const terminalId = hostIdToTerminalId.get(hostSessionId);
          return terminalId ? terminals.get(terminalId)?.output.snapshot().text : undefined;
        },
        liveHostSessions: async () => {
          if (!persistentHost) return null;
          const own = hostClient && !hostClient.closed ? hostClient : null;
          const probe = own ? null : await probeTerminalHostDetailed(persistentHost.dir);
          const client = own ?? (probe?.kind === "connected" ? probe.client : null);
          if (!client) return null;
          try {
            return new Set((await client.list()).filter((session) => !session.exited).map((session) => session.id));
          } finally {
            if (!own) client.close();
          }
        },
        onError: (message) => logger.warn(undefined, "[terminal] agent pane restore", { message }),
      })
    : null;
  const logger = createServiceLogger("terminal");
  // Memory Diagnostic Calculator: Client Closed Not Recycled pty when
  // It will only increase without decrease.
  const memoryDiagnostics = registerMemoryDiagnosticsProvider("terminal", () => ({
    open: terminals.size,
  }));

  function getTerminal(id: string): TerminalInstance {
    const t = terminals.get(id);
    if (!t) throw new Error(`Terminal not found: ${id}`);
    return t;
  }

  function forget(id: string): void {
    const terminal = terminals.get(id);
    if (!terminal) return;
    terminal.data.emitter.dispose();
    terminal.data.observers.dispose();
    terminal.exitEmitter.dispose();
    terminal.osc7577ResumeEmitter.dispose();
    terminals.delete(id);
    if (terminal.backend.kind === "host") hostIdToTerminalId.delete(terminal.backend.hostId);
  }

  function recordOsc7577Resume(
    terminalId: string,
    terminal: TerminalInstance,
    payload: Osc7577ResumePayload,
  ): void {
    terminal.latestOsc7577Resume = payload;
    terminal.osc7577ResumeEmitter.fire(payload);
    logger.info(undefined, "[terminal] intercepted OSC 7577 resume coordinates", {
      terminalId,
      profile: payload.profile,
      tokenPresent: payload.tokenPresent,
    });
    try {
      dependencies.onOsc7577Resume?.({
        terminalId,
        workspaceKey: terminal.workspaceKey,
        payload,
      });
    } catch (error) {
      logger.warn(undefined, "[terminal] OSC 7577 resume listener failed", {
        terminalId,
        error: getErrorMessage(error),
      });
    }
  }

  function notifyProgramExit(terminal: TerminalInstance, exitCode: number): void {
    if (!terminal.programExit || terminal.programExitCalled) return;
    terminal.programExitCalled = true;
    terminal.programExit(exitCode);
  }

  const TEARDOWN_AWAIT_CEILING_MS = 1_000;
  const pendingTeardowns = new Set<Promise<void>>();

  function trackTeardown(teardown: Promise<void>): Promise<void> {
    const tracked = teardown
      .catch((error: unknown) => {
        logger.warn(undefined, "[terminal] local PTY teardown failed", {
          error: getErrorMessage(error),
        });
      })
      .finally(() => {
        pendingTeardowns.delete(tracked);
      });
    pendingTeardowns.add(tracked);
    return tracked;
  }

  async function awaitPendingTeardowns(ceilingMs = TEARDOWN_AWAIT_CEILING_MS): Promise<void> {
    if (pendingTeardowns.size === 0) return;
    let timer: NodeJS.Timeout | null = null;
    try {
      await Promise.race([
        Promise.allSettled([...pendingTeardowns]),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, ceilingMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  function cleanupTerminal(id: string, options: { shuttingDown?: boolean } = {}): Promise<void> {
    const terminal = terminals.get(id);
    if (!terminal) {
      return Promise.resolve();
    }
    let teardown: Promise<void> = Promise.resolve();
    if (terminal.backend.kind === "local") {
      if (terminal.backend.owner.keepAwakeHoldId) {
        releaseKeepAwake(terminal.backend.owner.keepAwakeHoldId);
      }
      terminal.parkingLifetime?.requestStop();
      if (!terminal.backend.owner.exited) {
        teardown = trackTeardown(
          terminateLocalPtyProcessTree(terminal.backend.pty, undefined, {
            unrefTimer: !options.shuttingDown,
          }),
        );
      }
    } else if (terminal.backend.kind === "host" && terminal.backend.readOnly) {
      // Row 2696: closing an observer tab only stops watching; the owner's shell keeps running.
      terminal.backend.client.detach(terminal.backend.hostId);
      if (hostParkingLifetimes.get(terminal.backend.hostId) === terminal.parkingLifetime) {
        hostParkingLifetimes.delete(terminal.backend.hostId);
      }
      // No exit event follows a detach, so release this window's admission now.
      terminal.parkingLifetime?.observeExit();
    } else if (terminal.backend.kind === "host") {
      // Closing a tab ends its shell (spec: "Reattaching in the renderer").
      terminal.parkingLifetime?.requestStop();
      void terminal.backend.client.kill(terminal.backend.hostId).catch((error: unknown) => {
        logger.warn(undefined, "[terminal] ending a background terminal failed", {
          error: getErrorMessage(error),
        });
      });
      // The host's exit event may arrive after this tab is forgotten; the handoff release is
      // token-checked and will wait for the killed TUI process to exit.
      notifyProgramExit(terminal, 0);
    }
    const closedReplayKey = replayTerminals.delete(id) ? terminal.workspaceKey : undefined;
    forget(id);
    if (closedReplayKey !== undefined) {
      // A tab the user closed is not offered again; the others keep their record.
      const remaining = [...replayTerminals].some((other) => terminals.get(other)?.workspaceKey === closedReplayKey);
      if (remaining) scheduleReplaySave(closedReplayKey);
      else void replayStore?.clear(closedReplayKey).catch(() => undefined);
    }
    return teardown;
  }

  function registerTerminal(
    workspaceKey: string,
    backend: TerminalBackend,
    cwd: string,
    restoredOutput?: string,
    reservedId?: string,
    programExit?: (exitCode: number) => void,
  ): { id: string; instance: TerminalInstance } {
    const id = reservedId ?? String(nextId++);
    const output = new TerminalOutputBuffer();
    if (restoredOutput) output.append(restoredOutput);
    const channel = createBufferedDataChannel();
    const instance: TerminalInstance = {
      backend,
      workspaceKey,
      // Every chunk also lands in the output buffer UserTerminalRead reads.
      data: {
        ...channel,
        deliver(data) {
          output.append(data);
          channel.deliver(data);
        },
      },
      exitEmitter: new Emitter<number>(),
      osc7577ResumeEmitter: new Emitter<Osc7577ResumePayload>(),
      cwd,
      createdAt: Date.now(),
      output,
      size: { cols: 80, rows: 24 },
      ...(programExit ? { programExit } : {}),
    };
    terminals.set(id, instance);
    if (backend.kind === "host") hostIdToTerminalId.set(backend.hostId, id);
    return { id, instance };
  }

  async function readKeepRunningSetting(): Promise<boolean> {
    try {
      return (await dependencies.settingService.get()).terminalKeepRunningAfterQuit === true;
    } catch {
      return false;
    }
  }

  function attachClientListeners(client: TerminalHostClient): void {
    client.onData((hostId, data) => {
      const terminalId = hostIdToTerminalId.get(hostId);
      if (terminalId) terminals.get(terminalId)?.data.deliver(data);
    });
    client.onOsc7577Resume((hostId, payload) => {
      const terminalId = hostIdToTerminalId.get(hostId);
      if (!terminalId) return;
      const terminal = terminals.get(terminalId);
      if (!terminal) return;
      recordOsc7577Resume(terminalId, terminal, payload);
    });
    client.onExit((hostId, code) => {
      const lifetime = hostParkingLifetimes.get(hostId);
      if (lifetime) lifetime.observeExit();
      else { const exits = earlyHostExits.get(client) ?? new Set<string>(); exits.add(hostId); earlyHostExits.set(client, exits); }
      hostParkingLifetimes.delete(hostId);
      const terminalId = hostIdToTerminalId.get(hostId);
      if (!terminalId) return;
      const terminal = terminals.get(terminalId);
      terminal?.exitEmitter.fire(code);
      if (terminal) notifyProgramExit(terminal, code);
      forget(terminalId);
    });
    client.onClose(() => {
      if (hostClient === client) hostClient = null;
      // The host went away: its tabs end (spec: "Failure semantics").
      for (const [terminalId, terminal] of terminals) {
        if (terminal.backend.kind === "host" && terminal.backend.client === client) {
          terminal.exitEmitter.fire(1);
          forget(terminalId);
        }
      }
    });
  }

  async function ensureHostClient(
    config: PersistentTerminalHostConfig,
  ): Promise<TerminalHostClient> {
    if (hostClient && !hostClient.closed) return hostClient;
    if (!hostClientPromise) {
      ensureNodePtySpawnHelperExecutable();
      hostClientPromise = connectOrStartTerminalHost({
        dir: config.dir,
        launcher: config.launcher,
        env: process.env,
        limits: config.limits,
      })
        .then((client) => {
          hostClient = client;
          attachClientListeners(client);
          logger.info(undefined, "[terminal] connected to the terminal host", {
            hostPid: client.hostPid,
          });
          return client;
        })
        .finally(() => {
          hostClientPromise = null;
        });
    }
    return await hostClientPromise;
  }

  /** Ends a terminal host left running while the setting is off (spec: "No orphans when disabled"). */
  async function endHostIfDisabled(): Promise<void> {
    if (!persistentHost || (await readKeepRunningSetting())) return;
    // Any protocol version: a host left by another Orvlet version is ended too (spec: "Version handshake").
    if (await endTerminalHost(persistentHost.dir, hostClient)) {
      logger.info(undefined, "[terminal] the setting is off; ended the terminal host");
    }
  }
  if (persistentHost) {
    void endHostIfDisabled().catch(() => undefined);
  }

  function isReclaimableLocalTerminal(terminal: TerminalInstance, workspaceKey: string): boolean {
    return (
      terminal.backend.kind === "local" &&
      !terminal.isTaskHandoff &&
      terminal.workspaceKey === workspaceKey &&
      terminal.data.wasAbandoned()
    );
  }

  function countReclaimableLocalTerminals(workspaceKey: string): number {
    const normalizedKey = workspaceKey.trim();
    if (!normalizedKey) return 0;
    let count = 0;
    for (const terminal of terminals.values()) {
      if (isReclaimableLocalTerminal(terminal, normalizedKey)) {
        count += 1;
      }
    }
    return count;
  }

  /** Reclaims the oldest live abandoned in-process local PTY of this workspace (serialized). */
  function claimLocalTerminal(
    workspaceKey: string,
    size: { cols: number; rows: number },
  ): Promise<{
    id: string;
    scrollback: string;
    shell?: string;
    label?: string;
    shellIntegration?: TerminalShellIntegrationInfo;
  } | null> {
    const run = async () => {
      const normalizedKey = workspaceKey.trim();
      if (!normalizedKey) return null;
      const candidates = [...terminals.entries()]
        .filter(([, terminal]) => isReclaimableLocalTerminal(terminal, normalizedKey))
        .sort(([, left], [, right]) => left.createdAt - right.createdAt);
      const chosen = candidates[0];
      if (!chosen) return null;
      const [oldId, oldInstance] = chosen;
      if (oldInstance.backend.kind !== "local") return null;

      // Snapshot scrollback synchronously before rotating to a fresh channel with an empty pending
      // queue so output already present in scrollback is never replayed a second time on subscribe.
      const scrollback = oldInstance.output.snapshot().text;
      const newId = String(nextId++);
      const channel = createBufferedDataChannel();
      const output = oldInstance.output;
      const backend = oldInstance.backend;
      const newInstance: TerminalInstance = {
        ...(oldInstance.parkingLifetime ? { parkingLifetime: oldInstance.parkingLifetime } : {}),
        backend,
        workspaceKey: oldInstance.workspaceKey,
        data: {
          ...channel,
          deliver(data) {
            output.append(data);
            channel.deliver(data);
          },
        },
        exitEmitter: new Emitter<number>(),
        osc7577ResumeEmitter: new Emitter<Osc7577ResumePayload>(),
        ...(oldInstance.latestOsc7577Resume ? { latestOsc7577Resume: oldInstance.latestOsc7577Resume } : {}),
        cwd: oldInstance.cwd,
        createdAt: oldInstance.createdAt,
        ...(oldInstance.lastInputAt !== undefined ? { lastInputAt: oldInstance.lastInputAt } : {}),
        output,
        size: { ...oldInstance.size },
        ...(oldInstance.label ? { label: oldInstance.label } : {}),
        ...(oldInstance.shell ? { shell: oldInstance.shell } : {}),
        ...(oldInstance.shellIntegration ? { shellIntegration: oldInstance.shellIntegration } : {}),
        ...(oldInstance.isTaskHandoff ? { isTaskHandoff: true } : {}),
        ...(oldInstance.programExit ? { programExit: oldInstance.programExit } : {}),
        ...(oldInstance.programExitCalled ? { programExitCalled: true } : {}),
      };

      backend.owner.id = newId;
      backend.owner.instance = newInstance;
      if (replayTerminals.delete(oldId)) replayTerminals.add(newId);
      forget(oldId);
      terminals.set(newId, newInstance);

      if (size.cols >= 2 && size.rows >= 2) {
        try {
          backend.pty.resize(size.cols, size.rows);
          newInstance.size = { cols: size.cols, rows: size.rows };
        } catch {
          // Keep the previous size if resizing the live PTY fails.
        }
      }

      return {
        id: newId,
        scrollback,
        ...(newInstance.shell ? { shell: newInstance.shell } : {}),
        ...(newInstance.label ? { label: newInstance.label } : {}),
        ...(newInstance.shellIntegration ? { shellIntegration: newInstance.shellIntegration } : {}),
      };
    };
    const result = claimQueue.then(run, run);
    claimQueue = result.catch(() => undefined);
    return result;
  }

  /** Attach the oldest unattached background terminal of this workspace, if any (serialized). */
  function claimBackgroundTerminal(
    client: TerminalHostClient,
    workspaceKey: string,
  ): Promise<{
    hostId: string;
    scrollback: string;
    exited: { code: number } | null;
    label?: string;
    pid?: number;
    readOnly?: boolean;
  } | null> {
    const run = async () => {
      // A renderer reload leaves this Host's own sessions attached but unwatched: reclaim those first.
      for (const [terminalId, terminal] of terminals) {
        if (
          terminal.backend.kind === "host" &&
          terminal.backend.client === client &&
          terminal.workspaceKey === workspaceKey &&
          terminal.data.wasAbandoned()
        ) {
          const hostId = terminal.backend.hostId;
          const pid = terminal.hostPid;
          forget(terminalId);
          const attached = await client.attach(hostId);
          return { hostId, ...attached, ...(pid ? { pid } : {}) };
        }
      }
      const sessions = await client.list();
      const ownedIds = new Set(
        [...terminals.values()]
          .filter((terminal) => terminal.backend.kind === "host" && terminal.backend.client === client)
          .map((terminal) => (terminal.backend.kind === "host" ? terminal.backend.hostId : "")),
      );
      const candidates = sessions
        .filter(
          (session) =>
            session.workspaceKey === workspaceKey && !session.handoff && !ownedIds.has(session.id),
        )
        .sort((a, b) => a.createdAt - b.createdAt);
      for (const candidate of candidates) {
        // An older persistent host can still have an unsanitized name in its session list.
        const label = candidate.label && sanitizeTerminalTitle(candidate.label);
        try {
          const attached = await client.attach(candidate.id);
          return {
            hostId: candidate.id,
            ...attached,
            ...(label ? { label } : {}),
            ...(candidate.pid ? { pid: candidate.pid } : {}),
          };
        } catch {
          // Row 2696: another window owns it. A read-only observer still sees the same scrollback and output.
          try {
            const observed = await client.observe(candidate.id);
            return {
              hostId: candidate.id,
              ...observed,
              readOnly: true,
              ...(label ? { label } : {}),
              ...(candidate.pid ? { pid: candidate.pid } : {}),
            };
          } catch {
            // Taken by another window meanwhile; try the next one.
          }
        }
      }
      return null;
    };
    const result = claimQueue.then(run, run);
    claimQueue = result.catch(() => undefined);
    return result;
  }

  let integrationFiles: Promise<boolean> | null = null;
  /** Writes the integration scripts once per Host; false when they cannot be written. */
  function shellIntegrationReady(): Promise<boolean> {
    const dir = dependencies.shellIntegrationDir;
    if (!dir) return Promise.resolve(false);
    integrationFiles ??= ensureShellIntegrationFiles(dir).then(
      () => true,
      (error: unknown) => {
        logger.warn(undefined, "[terminal] shell integration scripts could not be written", {
          error: getErrorMessage(error),
        });
        return false;
      },
    );
    return integrationFiles;
  }

  async function prepareShellIntegration(
    shellPath: string,
    env: NodeJS.ProcessEnv,
  ): Promise<{
    env: Record<string, string>;
    args: string[];
    info: TerminalShellIntegrationInfo;
  } | null> {
    const kind = shellIntegrationShellFor(shellPath);
    const dir = dependencies.shellIntegrationDir;
    if (!kind || !dir || !(await shellIntegrationReady())) return null;
    const nonce = randomBytes(16).toString("hex");
    const plan = shellIntegrationLaunch({ shell: kind, dir, env, nonce, allowArgs: true });
    return plan ? { ...plan, info: { shell: kind, nonce } } : null;
  }

  const service: TerminalServiceImpl = {
    async create(params) {
      // Prepared programs enter the terminal host only through an explicitly enabled agent or task handoff.
      let launch: TerminalProgramLaunch | null = null;
      if (params.handoffId !== undefined) {
        launch =
          typeof params.handoffId === "string"
            ? (dependencies.takeHandoffLaunch?.(params.handoffId) ?? null)
            : null;
        if (!launch) throw new Error("This terminal handoff is no longer available.");
      }
      let shell = launch ? launch.file : "";
      let shellNotice: string | undefined;
      const cwd = launch ? launch.cwd : resolveTerminalCwd(params.cwd);
      let env = launch ? launch.env : resolveTerminalEnv();
      const workspaceKey = params.workspaceKey?.trim() || cwd;
      let parkingPermit: import("@orvlet/shared").WorktreeParkingUsePermit | undefined;
      try { parkingPermit = await dependencies.parkingAdmission?.acquireUse({ workspacePath: cwd, ...(workspaceKey !== cwd ? { workspaceIdentity: workspaceKey } : {}) }); }
      catch (error) { launch?.onExit(-1); throw error; }
      let parkingTransferred = false;
      let backendStartUncertain = false;
      const retainParkingPermit = (terminal: TerminalInstance) => {
        if (terminal.backend.kind === "ended") return;
        if (terminal.backend.kind === "host") {
          const previous = hostParkingLifetimes.get(terminal.backend.hostId);
          if (previous) { terminal.parkingLifetime = previous; return; }
        }
        terminal.parkingLifetime = createWorktreeProcessPermit(parkingPermit);
        parkingTransferred = true;
        if (terminal.backend.kind === "host") {
          const exits = earlyHostExits.get(terminal.backend.client);
          if (exits?.delete(terminal.backend.hostId)) terminal.parkingLifetime.observeExit();
          else hostParkingLifetimes.set(terminal.backend.hostId, terminal.parkingLifetime);
        }
      };
      try {
      const settings = await dependencies.settingService.get().catch(() => ({
        terminalFontFamily: undefined,
        terminalInheritSystemProfile: true,
        terminalKeepRunningAfterQuit: false,
        herdKeepAgentsRunning: false,
        terminalShellIntegration: undefined,
        terminalShellProfiles: undefined,
        terminalShellPreference: undefined,
      }));
      // A named shell profile (row 2486): its shell, arguments and environment; an unknown or unusable one is an error,
      // never a silent fallback to the default shell.
      let profileArgs: string[] = [];
      let profileName: string | undefined;
      let preventSleep = false;
      if (!launch && params.shellProfileId !== undefined) {
        const chosen = findTerminalShellProfile(settings.terminalShellProfiles, params.shellProfileId);
        if (!chosen) throw new Error("That shell profile no longer exists. Choose another in Settings → Terminal.");
        if (!isExecutable(chosen.shell)) throw new Error(`The shell ${chosen.shell} of profile "${chosen.name}" was not found or cannot run.`);
        shell = chosen.shell;
        profileArgs = chosen.args;
        profileName = chosen.name;
        preventSleep = chosen.preventSleep === true && dependencies.keepAwake !== undefined;
        env = { ...env, ...chosen.env };
      } else if (!launch) {
        const resolvedShell = await resolveInteractiveShell({
          preference: settings.terminalShellPreference,
          env: process.env,
        });
        shell = resolvedShell.shell;
        if (resolvedShell.warning) {
          shellNotice = resolvedShell.warning;
          logger.warn(undefined, "[terminal] configured interactive shell unavailable; using default shell", {
            requestedShell: resolvedShell.requestedShell,
            fallbackShell: resolvedShell.shell,
          });
        }
      }
      // Coding agents go to the terminal host only with their own sub-option (specs/herd.md); other
      // task handoffs require their explicit persistent-handoff marker. Other programs stay local.
      const hostedAgent = Boolean(launch?.agentId && settings.herdKeepAgentsRunning === true);
      const useHost = Boolean(
        persistentHost &&
        settings.terminalKeepRunningAfterQuit === true &&
        (!launch || hostedAgent || launch.persistentHandoff) &&
        profileArgs.length === 0 &&
        !preventSleep,
      );
      // Shell integration (specs/terminal-workbench.md): zsh everywhere, bash only where arguments reach it.
      const integration =
        launch || settings.terminalShellIntegration === false || profileArgs.length > 0
          ? null
          : await prepareShellIntegration(shell, env);
      if (integration) env = { ...env, ...integration.env };
      const fontProfile = resolveTerminalFontProfile({
        settings,
        env: process.env,
      });
      const profile = {
        shell: launch ? launch.label : (profileName ?? shell),
        fontFamily: fontProfile.fontFamily,
        fontSize: fontProfile.fontSize,
        theme: fontProfile.theme,
        themeExplicit: fontProfile.themeExplicit === true,
        fontFamilySource: fontProfile.source,
      };

      const tryReattachLocalTerminal = async () => {
        if (!params.reattach || launch || params.shellProfileId !== undefined) return null;
        const reclaimed = await claimLocalTerminal(workspaceKey, {
          cols: params.cols,
          rows: params.rows,
        });
        if (!reclaimed) return null;
        logger.info(undefined, "[terminal] reattached an in-process terminal", {
          terminalId: reclaimed.id,
        });
        return {
          id: reclaimed.id,
          ...profile,
          ...(reclaimed.shell ? { shell: reclaimed.shell } : {}),
          ...(reclaimed.label ? { title: reclaimed.label } : {}),
          ...(reclaimed.shellIntegration ? { shellIntegration: reclaimed.shellIntegration } : {}),
          restored: {
            scrollback: reclaimed.scrollback
              ? `${RESTORED_SCROLLBACK_PREFIX}${reclaimed.scrollback}`
              : "",
            exited: null,
          },
        };
      };

      let backgroundNotice: string | undefined;
      let handoffCreateAttempted = false;
      if (persistentHost && useHost) {
        try {
          const client = await ensureHostClient(persistentHost);
          if (launch?.persistentHandoff && !client.supportsDetachedHandoffCreate) {
            backgroundNotice = "[This terminal host cannot keep task handoffs running after quit.]";
          } else if (params.reattach && !launch) {
            const claimed = await claimBackgroundTerminal(client, workspaceKey);
            if (claimed) {
              const backend: TerminalBackend = claimed.exited
                ? { kind: "ended" }
                : {
                    kind: "host",
                    hostId: claimed.hostId,
                    client,
                    ...(claimed.readOnly ? { readOnly: true } : {}),
                  };
              const { id, instance: reattached } = registerTerminal(
                workspaceKey,
                backend,
                cwd,
                claimed.scrollback,
              );
              retainParkingPermit(reattached);
              if (claimed.pid) reattached.hostPid = claimed.pid;
              logger.info(undefined, "[terminal] reattached a background terminal", {
                terminalId: id,
                exited: Boolean(claimed.exited),
              });
              return {
                id,
                ...profile,
                // A kept agent comes back under its own label; a user's custom tab name is the title.
                ...(claimed.label && !claimed.readOnly ? { shell: claimed.label } : {}),
                ...(claimed.readOnly ? { readOnly: true } : {}),
                ...(claimed.label ? { title: claimed.label } : {}),
                restored: {
                  scrollback: claimed.scrollback
                    ? `${RESTORED_SCROLLBACK_PREFIX}${claimed.scrollback}`
                    : "",
                  exited: claimed.exited,
                },
              };
            }
            const reclaimedLocal = await tryReattachLocalTerminal();
            if (reclaimedLocal) return reclaimedLocal;
          }
          if (launch?.persistentHandoff && client.supportsDetachedHandoffCreate) {
            handoffCreateAttempted = true;
            backendStartUncertain = true;
            const created = await client.createHandoff({
              workspaceKey,
              cwd,
              cols: params.cols,
              rows: params.rows,
              shell,
              args: launch.args,
              env: toStringEnv(env),
              handoff: launch.persistentHandoff,
            });
            const hostedId = String(nextId++);
            const { id, instance: hosted } = registerTerminal(
              workspaceKey,
              { kind: "host", hostId: created.id, client },
              cwd,
              undefined,
              hostedId,
              launch.onExit,
            );
            retainParkingPermit(hosted);
            backendStartUncertain = false;
            hosted.size = { cols: params.cols, rows: params.rows };
            hosted.hostPid = created.pid;
            launch.onStarted(id, created.pid);
            return { id, ...profile };
          }

          if (!launch?.persistentHandoff) {
            // The terminal host starts shells without arguments: bash gets no integration there.
            const hostIntegration =
              integration && integration.args.length === 0 ? integration : null;
            const hostedId = String(nextId++);
            const hostEnv = {
              ...(hostIntegration ? env : withoutShellIntegrationEnv(env, integration)),
              ...dependencies.paneEnv?.({ workspaceKey, terminalId: hostedId }),
            };
            backendStartUncertain = true;
            const created = await client.create({
              workspaceKey,
              cwd,
              cols: params.cols,
              rows: params.rows,
              shell,
              env: toStringEnv(hostEnv),
              ...(launch
                ? { args: launch.args, label: launch.label, agentId: launch.agentId }
                : {}),
            });
            const agentLaunch = launch?.agentId ? launch : undefined;
            const { id, instance: hosted } = registerTerminal(
              workspaceKey,
              { kind: "host", hostId: created.id, client },
              cwd,
              launch?.prelude,
              hostedId,
              launch
                ? (exitCode: number) => {
                    if (agentLaunch) agentPaneRestore?.ended(created.id);
                    launch.onExit(exitCode);
                  }
                : undefined,
            );
            retainParkingPermit(hosted);
            backendStartUncertain = false;
            hosted.size = { cols: params.cols, rows: params.rows };
            hosted.hostPid = created.pid;
            if (launch) {
              launch.onStarted(id);
            }
            // A persistent coding-agent pane gets a restore record (specs/agent-pane-restart-restore.md).
            if (agentLaunch?.agentId) {
              agentPaneRestore?.started({
                hostSessionId: created.id,
                workspaceKey,
                cwd,
                agentId: agentLaunch.agentId,
                label: agentLaunch.label,
                startedAt: Date.now(),
              });
            }
            return {
              id,
              ...profile,
              ...(shellNotice ? { shellNotice } : {}),
              ...(hostIntegration ? { shellIntegration: hostIntegration.info } : {}),
              ...(launch?.prelude ? { restored: { scrollback: launch.prelude, exited: null } } : {}),
            };
          }
        } catch (error) {
          const message = getErrorMessage(error);
          if (handoffCreateAttempted) {
            launch?.onExit(-1);
            throw new Error(`Failed to start the Orvlet terminal program: ${message}`);
          }
          // Too many sessions is the user's limit, not a failure of the host: say so and stop.
          if (/Too many background (terminals|agents)/.test(message)) throw new Error(message);
          if (backendStartUncertain) throw new Error("Terminal creation outcome is uncertain; checkout admission is retained until ownership can be reconciled.");
          backgroundNotice = `[Background terminals are unavailable: ${message}]`;
          logger.warn(undefined, "[terminal] terminal host unavailable; using a local terminal", {
            error: message,
          });
        }
      } else if (persistentHost) {
        void endHostIfDisabled().catch(() => undefined);
      }

      const reclaimedLocal = await tryReattachLocalTerminal();
      if (reclaimedLocal) return reclaimedLocal;

      const nodePty = await loadNodePtyModule();
      ensureNodePtySpawnHelperExecutable();
      const localId = String(nextId++);
      const replayText = launch ? undefined : await takeReplay(workspaceKey);
      env = { ...env, ...dependencies.paneEnv?.({ workspaceKey, terminalId: localId }) };
      let p: IPty;
      try {
        backendStartUncertain = true;
        p = spawnTerminalProcess({
          nodePty,
          shell,
          args: launch?.args ?? (profileArgs.length > 0 ? profileArgs : (integration?.args ?? [])),
          cols: params.cols,
          rows: params.rows,
          cwd,
          env,
        });
      } catch (error) {
        launch?.onExit(-1);
        throw new Error(
          launch
            ? `Failed to start the Orvlet terminal program: ${getErrorMessage(error)}`
            : `Failed to start terminal with shell '${shell}' in '${cwd}': ${getErrorMessage(error)}`,
        );
      }

      const localOwner: LocalTerminalOwner = {
        id: localId,
        instance: undefined as unknown as TerminalInstance,
        ...(preventSleep ? { keepAwakeHoldId: `terminal-${localId}` } : {}),
      };
      const { id, instance } = registerTerminal(
        workspaceKey,
        { kind: "local", pty: p, owner: localOwner },
        cwd,
        launch?.prelude,
        localId,
      );
      localOwner.id = id;
      localOwner.instance = instance;
      instance.shell = profile.shell;
      if (integration) instance.shellIntegration = integration.info;
      if (launch?.persistentHandoff) instance.isTaskHandoff = true;
      retainParkingPermit(instance);
      backendStartUncertain = false;
      instance.size = { cols: params.cols, rows: params.rows };
      if (!launch && replayStore) replayTerminals.add(id);
      const osc7577Interceptor = createOsc7577StreamInterceptor({
        onResume: (payload) => recordOsc7577Resume(localOwner.id, localOwner.instance, payload),
        onMalformed: (reason) => {
          logger.warn(undefined, "[terminal] dropped malformed OSC 7577 sequence", {
            terminalId: localOwner.id,
            reason,
          });
        },
      });
      p.onData((data) => {
        const visible = osc7577Interceptor.push(data);
        if (visible.length === 0) return;
        localOwner.instance.data.deliver(visible);
        if (replayTerminals.has(localOwner.id)) scheduleReplaySave(workspaceKey);
      });
      if (localOwner.keepAwakeHoldId) holdKeepAwake(localOwner.keepAwakeHoldId);
      p.onExit(({ exitCode }) => {
        const trailing = osc7577Interceptor.flush();
        if (trailing.length > 0) {
          localOwner.instance.data.deliver(trailing);
        }
        localOwner.exited = true;
        if (localOwner.keepAwakeHoldId) releaseKeepAwake(localOwner.keepAwakeHoldId);
        localOwner.instance.parkingLifetime?.observeExit();
        localOwner.instance.exitEmitter.fire(exitCode);
        replayTerminals.delete(localOwner.id);
        forget(localOwner.id);
        launch?.onExit(exitCode);
      });
      launch?.onStarted(id);
      return {
        id,
        ...profile,
        ...(launch?.prelude
          ? { restored: { scrollback: launch.prelude, exited: null } }
          : replayText
            ? { restored: { scrollback: replayText, exited: null } }
            : {}),
        ...(backgroundNotice ? { backgroundNotice } : {}),
        ...(shellNotice ? { shellNotice } : {}),
        ...(integration ? { shellIntegration: integration.info } : {}),
      };
      } finally { if (!parkingTransferred && !backendStartUncertain) parkingPermit?.release(); }
    },

    async write(params: { id: string; data: string }): Promise<void> {
      const terminal = getTerminal(params.id);
      terminal.lastInputAt = Date.now();
      const backend = terminal.backend;
      // Row 2696: an observer never owns the PTY, so its keystrokes are not sent.
      if (backend.kind === "local") backend.pty.write(params.data);
      else if (backend.kind === "host" && !backend.readOnly) backend.client.input(backend.hostId, params.data);
    },

    async rename(params: { id: string; name: string }): Promise<string | null> {
      const terminal = terminals.get(params.id);
      if (!terminal) return null;
      const label = sanitizeTerminalTitle(params.name);
      if (terminal.backend.kind === "host") {
        return await terminal.backend.client.rename(terminal.backend.hostId, label);
      }
      terminal.label = label || undefined;
      return terminal.label ?? null;
    },

    listPaneSnapshots(maxChars = 64 * 1024) {
      return [...terminals.entries()].map(([terminalId, terminal]) => ({
        terminalId,
        workspaceKey: terminal.workspaceKey,
        cwd: terminal.cwd,
        createdAt: terminal.createdAt,
        pid:
          terminal.backend.kind === "local" ? terminal.backend.pty.pid : (terminal.hostPid ?? null),
        raw: terminal.output.snapshot().text.slice(-maxChars),
        cols: terminal.size.cols,
        rows: terminal.size.rows,
      }));
    },

    async readUserTerminalOutput(request) {
      return readUserTerminalOutput(terminals, request);
    },

    snapshotWorkspaceTerminalOutput({ workspaceKey }) {
      return captureInterruptedTerminalSnapshot(
        [...terminals.entries()].map(([terminalId, terminal]) => ({
          terminalId,
          workspaceKey: terminal.workspaceKey,
          createdAt: terminal.createdAt,
          ...(terminal.lastInputAt !== undefined ? { lastInputAt: terminal.lastInputAt } : {}),
          output: terminal.output,
        })),
        workspaceKey,
      );
    },

    async resize(params: { id: string; cols: number; rows: number }): Promise<void> {
      const terminal = getTerminal(params.id);
      terminal.size = { cols: params.cols, rows: params.rows };
      const backend = terminal.backend;
      if (backend.kind === "local") backend.pty.resize(params.cols, params.rows);
      // An observer does not resize the owner's PTY.
      else if (backend.kind === "host" && !backend.readOnly)
        backend.client.resize(backend.hostId, params.cols, params.rows);
    },

    async listProcesses() {
      return processMonitor.list();
    },

    async stopProcess(params: { pid: number; startedAt: string; signal: "SIGTERM" | "SIGKILL" }) {
      return processMonitor.stop(params);
    },

    async getForegroundProcess(params: { id: string }): Promise<{ busy: boolean; name: string | null }> {
      const terminal = terminals.get(params.id);
      if (!terminal) return { busy: false, name: null };
      const backend = terminal.backend;
      const shellPid = backend.kind === "local" ? backend.pty.pid : terminal.hostPid;
      return shellPid ? await readForegroundProcess(shellPid) : { busy: false, name: null };
    },

    async readGraphicsFile(params: KittyFileRequest): Promise<KittyFileResult> {
      if (!params || typeof params.path !== "string" || (params.medium !== "f" && params.medium !== "t")) {
        return { ok: false, error: "The request is not valid." };
      }
      return readKittyGraphicsFile({ path: params.path, medium: params.medium, offset: Number(params.offset) || 0, size: Number(params.size) || 0 });
    },

    async stopLocalServer(params: { pid: number; port: number }) {
      return stopLocalServer(params, () => service.listLocalServers());
    },

    async listLocalServers(): Promise<LocalServerList> {
      return discoverLocalServers({
        roots: async () => {
          const terminal: number[] = [];
          for (const entry of terminals.values()) {
            const pid = entry.backend.kind === "local" ? entry.backend.pty.pid : entry.hostPid;
            if (pid) terminal.push(pid);
          }
          const extra = (await dependencies.environmentRoots?.()) ?? { agent: [], script: [] };
          return { terminal, agent: extra.agent, script: extra.script };
        },
      });
    },

    async dispose(params: { id: string }): Promise<void> {
      void cleanupTerminal(params.id);
      await awaitPendingTeardowns();
    },

    // A terminal can end between `create` and the renderer's subscription (its shell exited, or the
    // terminal host connection closed). Throwing from an RPC event listener would take down the
    // whole Local Host, so an unknown id gets no data and an immediate exit instead.
    onDynamicData(id: string): Event<string> {
      return terminals.get(id)?.data.emitter.event ?? noTerminalData;
    },

    observeDynamicData(id: string): Event<string> {
      return terminals.get(id)?.data.observers.event ?? noTerminalData;
    },

    onDynamicExit(id: string): Event<number> {
      return terminals.get(id)?.exitEmitter.event ?? endedTerminalExit;
    },

    onDynamicOsc7577Resume(id: string): Event<Osc7577ResumePayload> {
      return terminals.get(id)?.osc7577ResumeEmitter.event ?? noTerminalOsc7577Resume;
    },

    async getLatestOsc7577Resume(params: { id: string }): Promise<Osc7577ResumePayload | null> {
      return terminals.get(params.id)?.latestOsc7577Resume ?? null;
    },

    async openTmuxControl(params: {
      sessionName: string;
      cwd?: string;
      cols?: number;
      rows?: number;
    }): Promise<{ id: string; snapshot: TmuxControlSnapshot }> {
      const sessionName = params.sessionName.trim();
      if (!sessionName || sessionName.length > 200) throw new Error("Enter a tmux session name (at most 200 characters).");
      const nodePty = await loadNodePtyModule();
      const id = `tmux-${nextTmuxControlId++}`;
      const cwd = resolveTerminalCwd(params.cwd);
      const emitter = new Emitter<TmuxControlSnapshot>();
      const env = toStringEnv(resolveTerminalEnv());
      const client = new TmuxControlClient({
        spawn: (file, args, options) => nodePty.spawn(file, args, {
          // node-pty sets TERM to `name`; tmux refuses a terminal type it does not know.
          name: options.env.TERM || "xterm-256color",
          cols: options.cols,
          rows: options.rows,
          cwd: options.cwd,
          env: options.env,
        }),
        binary: process.env.ORVLET_TMUX_BINARY?.trim() || "tmux",
        sessionName,
        cwd,
        ...(process.env.ORVLET_TMUX_SOCKET?.trim() ? { socket: process.env.ORVLET_TMUX_SOCKET.trim() } : {}),
        ...(params.cols ? { cols: params.cols } : {}),
        ...(params.rows ? { rows: params.rows } : {}),
        env,
      });
      tmuxControls.set(id, { client, emitter });
      client.onChange((snapshot) => emitter.fire(snapshot));
      const snapshot = client.start();
      logger.info(undefined, "[terminal] tmux control-mode attachment opened", {
        id,
        sessionName,
        ended: snapshot.ended,
      });
      return { id, snapshot };
    },

    onTmuxControl(id: string): Event<TmuxControlSnapshot> {
      return tmuxControls.get(id)?.emitter.event ?? (() => ({ dispose: () => undefined }));
    },

    async writeTmuxControl(params: { id: string; command: string }): Promise<void> {
      const control = tmuxControls.get(params.id);
      if (!control) return;
      control.client.send(params.command);
    },

    async closeTmuxControl(params: { id: string }): Promise<void> {
      const control = tmuxControls.get(params.id);
      if (!control) return;
      tmuxControls.delete(params.id);
      control.client.close();
      control.emitter.dispose();
    },

    async listAgentPaneRestoreOffers(params: { workspaceKey: string }) {
      return agentPaneRestore ? await agentPaneRestore.offers(params.workspaceKey) : [];
    },

    async resolveAgentPaneRestore(params) {
      if (!agentPaneRestore || !restoreConfig) return { launched: [], failed: [] };
      const records: AgentPaneRestoreRecord[] = await agentPaneRestore.take(params.workspaceKey);
      if (params.decision === "decline") return { launched: [], failed: [] };
      const launched = [];
      const failed = [];
      for (const record of records) {
        const args = agentResumeArgs(record.agentId, record.sessionId);
        try {
          const prepared = await restoreConfig.prepareLaunch({
            agentId: record.agentId,
            cwd: record.cwd,
            ...(params.workspaceIdentity ? { workspaceIdentity: params.workspaceIdentity } : {}),
            ...(args ? { args } : {}),
            prelude: agentPaneRestorePrelude({
              label: record.label,
              ...(record.scrollback ? { scrollback: record.scrollback } : {}),
              ...(args && record.sessionId ? { resumedSessionId: record.sessionId } : {}),
            }),
          });
          launched.push({ hostSessionId: record.hostSessionId, launchId: prepared.launchId, title: prepared.title, cwd: record.cwd });
        } catch (error) {
          failed.push({ hostSessionId: record.hostSessionId, label: record.label, message: getErrorMessage(error) });
        }
      }
      return { launched, failed };
    },

    async saveAgentPaneRestore(reason: "shutdown" | "quit") {
      await Promise.all([...new Set([...replayTerminals].map((id) => terminals.get(id)?.workspaceKey).filter((key): key is string => key !== undefined))].map(saveReplay));
      await agentPaneRestore?.save(reason);
    },

    async listBackgroundTerminals(params: { workspaceKey: string }) {
      const normalizedWorkspaceKey = params.workspaceKey.trim();
      const localUnattached = countReclaimableLocalTerminals(normalizedWorkspaceKey);
      if (!persistentHost || !(await readKeepRunningSetting())) {
        return { unattached: localUnattached };
      }
      const ownClient = hostClient && !hostClient.closed ? hostClient : null;
      // Row 2696: a running host may hold a terminal another window owns; connect (never start) to see it.
      const probe = ownClient ? null : await probeTerminalHostDetailed(persistentHost.dir).catch(() => null);
      const client = ownClient ?? (probe?.kind === "connected" ? probe.client : null);
      if (!client) return { unattached: localUnattached };
      try {
        const sessions = await client.list().catch(() => []);
        // Row 2696: a session another window owns is offered too; this window opens it as an observer.
        const ownedIds = new Set(
          [...terminals.values()]
            .filter((terminal) => terminal.backend.kind === "host" && terminal.backend.client === client)
            .map((terminal) => (terminal.backend.kind === "host" ? terminal.backend.hostId : "")),
        );
        const hostUnattached = sessions.filter(
          (session) =>
            session.workspaceKey === normalizedWorkspaceKey &&
            !session.handoff &&
            !ownedIds.has(session.id),
        ).length;
        return { unattached: hostUnattached + localUnattached };
      } finally {
        if (!ownClient) client.close();
      }
    },

    async getBackgroundTerminalStatus(options) {
      if (!persistentHost) return { supported: false, running: 0 };
      const ownClient = hostClient && !hostClient.closed ? hostClient : null;
      let client = ownClient;
      if (!client) {
        const probe = (options?.strict ? await probeTerminalHostForAdmission(persistentHost.dir) : await probeTerminalHostDetailed(persistentHost.dir));
        // A host of another Orvlet version: its shells cannot be counted, but it can be ended.
        if (probe.kind === "incompatible")
          return { supported: true, running: 0, otherVersion: true };
        client = probe.kind === "connected" ? probe.client : null;
      }
      if (!client) return { supported: true, running: 0 };
      try {
        const sessions = await client.list(options);
        return { supported: true, running: sessions.filter((session) => !session.exited).length };
      } finally {
        if (!ownClient) client.close();
      }
    },

    async listDetachedHandoffs() {
      if (!persistentHost) return [];
      const ownClient = hostClient && !hostClient.closed ? hostClient : null;
      const probe = ownClient ? null : await probeTerminalHostDetailed(persistentHost.dir);
      const client = ownClient ?? (probe?.kind === "connected" ? probe.client : null);
      if (!client) return [];
      try {
        const sessions = await client.list();
        return sessions.flatMap((session) =>
          session.handoff && session.pid && !session.exited
            ? [
                {
                  hostSessionId: session.id,
                  pid: session.pid,
                  workspaceKey: session.workspaceKey,
                  taskId: session.handoff.taskId,
                  handoffId: session.handoff.handoffId,
                  createdAt: session.createdAt,
                },
              ]
            : [],
        );
      } finally {
        if (!ownClient) client.close();
      }
    },

    async stopDetachedHandoff(hostSessionId: string) {
      if (!persistentHost) return;
      const ownClient = hostClient && !hostClient.closed ? hostClient : null;
      const probe = ownClient ? null : await probeTerminalHostDetailed(persistentHost.dir);
      const client = ownClient ?? (probe?.kind === "connected" ? probe.client : null);
      if (!client) return;
      try {
        const session = (await client.list()).find((entry) => entry.id === hostSessionId);
        // Only a handoff program; a shell or kept agent is never ended through this path.
        if (session?.handoff) await client.kill(hostSessionId);
      } finally {
        if (!ownClient) client.close();
      }
    },

    async endBackgroundTerminals() {
      if (!persistentHost) return { ended: 0 };
      const probe =
        hostClient && !hostClient.closed
          ? ({ kind: "connected", client: hostClient } as const)
          : await probeTerminalHostDetailed(persistentHost.dir);
      if (probe.kind === "none") return { ended: 0 };
      if (probe.kind === "incompatible") {
        await endTerminalHost(persistentHost.dir);
        logger.info(undefined, "[terminal] ended a terminal host of another Orvlet version");
        return { ended: 0 };
      }
      const client = probe.client;
      const sessions = await client.list().catch(() => []);
      await client.killAll();
      client.close();
      logger.info(undefined, "[terminal] ended all background terminals", {
        count: sessions.length,
      });
      return { ended: sessions.filter((session) => !session.exited).length };
    },

    async importSettings() {
      return importTerminalSettings();
    },

    async listAvailableShells() {
      return await detectInstalledShells({ env: process.env });
    },

    async validateShellPath(params: { path: string }) {
      return await validateCustomShellExecutable(params.path);
    },

    async hibernateAgentPane({ id }): Promise<AgentHibernationOutcome> {
      const terminal = terminals.get(id);
      if (!terminal) return { ok: false, message: "This terminal has closed." };
      const shellPid = terminal.backend.kind === "local" ? terminal.backend.pty.pid : terminal.hostPid;
      if (!shellPid) return { ok: false, message: "This terminal has no running process." };
      const foreground = await readForegroundProcess(shellPid);
      const agentId = hibernatableAgentId(foreground.name);
      if (!agentId) {
        return {
          ok: false,
          message: "Only Claude Code and Codex panes can hibernate with their conversation; this pane is not one of them.",
        };
      }
      const sessionId = await findAgentSessionId({
        agentId,
        cwd: terminal.cwd,
        startedAt: terminal.createdAt,
        ...(process.env.HOME?.trim() ? { home: process.env.HOME.trim() } : {}),
      });
      if (!sessionId) {
        return {
          ok: false,
          message: "The agent has not written a resumable session for this folder yet; wait for its first turn and try again.",
        };
      }
      const scrollback = terminal.output.snapshot().text.slice(-AGENT_PANE_RESTORE_SCROLLBACK_CHARS);
      const pane = {
        id: randomUUID(),
        workspaceKey: terminal.workspaceKey,
        cwd: terminal.cwd,
        agentId,
        label: agentId === "claude-code" ? "Claude Code" : "Codex",
        sessionId,
        scrollback,
        hibernatedAt: Date.now(),
      };
      // A CLI hibernate ends the process from the Host; the renderer's tab closes on this exit
      // exactly as if the process had ended on its own.
      terminal.exitEmitter.fire(0);
      cleanupTerminal(id);
      await hibernatedStore?.save(pane).catch((error: unknown) =>
        logger.warn(undefined, "[terminal] saving the hibernated agent record failed", {
          error: error instanceof Error ? error.message : String(error),
        }));
      logger.info(undefined, "[terminal] hibernated an agent pane", {
        agentId,
        sessionId,
        terminalId: id,
      });
      return { ok: true, pane };
    },

    async listHibernatedAgents() {
      return (await hibernatedStore?.list()) ?? [];
    },

    async wakeHibernatedAgent({ id }): Promise<AgentWakeOutcome> {
      const store = hibernatedStore;
      if (!store) return { ok: false, message: "This Host does not keep hibernated agents." };
      const pane = await store.take(id);
      if (!pane) return { ok: false, message: "That hibernated agent is unknown or was already woken." };
      try {
        if (!restoreConfig) throw new Error("This Host cannot start agents.");
        const prepared = await service.prepareAgentWake!(pane);
        const created = await service.create({
          cols: 120,
          rows: 40,
          cwd: pane.cwd,
          workspaceKey: pane.workspaceKey,
          handoffId: prepared.launchId,
        });
        logger.info(undefined, "[terminal] woke a hibernated agent pane", {
          agentId: pane.agentId,
          sessionId: pane.sessionId,
          terminalId: created.id,
        });
        return { ok: true, terminalId: created.id, pane };
      } catch (error) {
        // The record stays so the user can retry, exactly as the UI's wake does.
        await store.save(pane).catch(() => undefined);
        return { ok: false, message: error instanceof Error ? error.message : String(error) };
      }
    },

    async prepareAgentWake(pane: HibernatedAgentPane): Promise<PreparedAgentWake> {
      if (!restoreConfig) throw new Error("This Host cannot start agents.");
      const args = agentResumeArgs(pane.agentId, pane.sessionId);
      if (!args) throw new Error("This agent has no resume command.");
      const prepared = await restoreConfig.prepareLaunch({
        agentId: pane.agentId,
        cwd: pane.cwd,
        workspaceIdentity: pane.workspaceKey,
        args,
        prelude: hibernationWakePrelude(pane),
      });
      await hibernatedStore?.remove(pane.id).catch(() => undefined);
      return { launchId: prepared.launchId, title: prepared.title };
    },

    async evaluateOsc52ClipboardConsent(params: Osc52ConsentRequest): Promise<Osc52ConsentVerdict> {
      return await osc52ConsentStore.evaluate(params);
    },

    async setOsc52HostConsent(params: {
      hostId: string;
      decision: "allow" | "deny";
    }): Promise<Record<string, "allow" | "deny">> {
      return await osc52ConsentStore.setHostDecision(params.hostId, params.decision);
    },

    async clearOsc52HostConsent(params: { hostId: string }): Promise<Record<string, "allow" | "deny">> {
      return await osc52ConsentStore.clearHostDecision(params.hostId);
    },

    async listOsc52HostConsents(): Promise<Record<string, "allow" | "deny">> {
      return await osc52ConsentStore.list();
    },

    detachLocalClient(): void {
      for (const terminal of terminals.values()) {
        if (terminal.backend.kind === "local") {
          terminal.data.markAbandoned();
        }
      }
    },

    async disposeAll(): Promise<void> {
      agentPaneRestore?.dispose();
      memoryDiagnostics.dispose();
      // app when closed host process It will only end itself before terminal The Son shell No one by one kill.
      // A local cleaning entrance, and host The output link can synchronize all surviving terminal processes.
      // Background terminals are only detached: closing the connection keeps their shells running.
      for (const [id, terminal] of Array.from(terminals.entries())) {
        if (terminal.backend.kind === "local") void cleanupTerminal(id, { shuttingDown: true });
        else forget(id);
      }
      for (const holdId of Array.from(keepAwakeTimers.keys())) releaseKeepAwake(holdId);
      hostClient?.close();
      hostClient = null;
      await awaitPendingTeardowns();
    },

    async disposeAllAndWait(): Promise<void> {
      await service.disposeAll();
    },
  };

  return service;
}
