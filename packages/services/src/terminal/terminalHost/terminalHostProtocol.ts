/**
 * Terminal host wire protocol and private folder rules (specs/persistent-terminals.md).
 * Newline-delimited JSON over a Unix socket in a 0700 folder, authenticated by a token file.
 */
import { sanitizeTerminalTitle } from "@orvlet/shared/terminal-insertion";
import type { Osc7577ResumePayload } from "@orvlet/shared/cli-and-ops/terminal-osc7577-and-notices";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ensurePrivateDirectory,
  isValidWindowsNamedPipePath,
} from "@orvlet/shared/windows-acl";

/**
 * Version 2 added the version handshake (specs/persistent-terminals.md, "Version handshake").
 * Version 3 added program sessions: `create` with `args`, `label` and `agentId` for coding agents
 * that keep running after quit (specs/herd.md, "Persistent agent panes").
 * Version 1 is the protocol before the handshake: a host of that version closes a hello of any other
 * version without a reply and is ended with its own `killAll`.
 */
export const TERMINAL_HOST_PROTOCOL_VERSION = 3;
export const TERMINAL_HOST_LEGACY_PROTOCOL_VERSION = 1;
/** The argv marker every terminal host process is started with (checked before signalling a pid). */
export const TERMINAL_HOST_ARGV_MARKER = "--orvlet-terminal-host";
export const TERMINAL_HOST_MAX_LINE_BYTES = 4 * 1024 * 1024;
export const TERMINAL_HOST_SCROLLBACK_CHARS = 512 * 1024;
export const TERMINAL_HOST_DEFAULT_MAX_SESSIONS = 16;
/** Agent program sessions have their own cap next to the shells'. */
export const TERMINAL_HOST_DEFAULT_MAX_AGENT_SESSIONS = 16;
const MAX_PROGRAM_ARGS = 256;
export const TERMINAL_HOST_DEFAULT_IDLE_MS = 24 * 60 * 60 * 1000;
export const TERMINAL_HOST_DEFAULT_EMPTY_EXIT_MS = 30 * 1000;
export const TERMINAL_HOST_HELLO_TIMEOUT_MS = 2_000;
export const TERMINAL_HOST_KILL_GRACE_MS = 1_500;
/** Terminal sizes the host accepts (`create` and `resize`); anything else closes the connection. */
export const TERMINAL_HOST_MIN_SIZE = 2;
export const TERMINAL_HOST_MAX_SIZE = 1000;

/**
 * Clamps a terminal dimension into the range the host accepts. A terminal measured while hidden
 * (zero height or width) reports 0 or 1 rows; sending that would make the host drop the whole
 * connection and with it every background terminal of the window.
 */
export function clampTerminalHostSize(value: number): number {
  if (!Number.isFinite(value)) return 80;
  return Math.min(TERMINAL_HOST_MAX_SIZE, Math.max(TERMINAL_HOST_MIN_SIZE, Math.floor(value)));
}

export const TERMINAL_HOST_ENV = {
  dir: "ORVLET_TERMINAL_HOST_DIR",
  idleMs: "ORVLET_TERMINAL_HOST_IDLE_MS",
  emptyExitMs: "ORVLET_TERMINAL_HOST_EMPTY_EXIT_MS",
  maxSessions: "ORVLET_TERMINAL_HOST_MAX_SESSIONS",
  maxAgentSessions: "ORVLET_TERMINAL_HOST_MAX_AGENT_SESSIONS",
} as const;

export interface TerminalHostSessionInfo {
  id: string;
  workspaceKey: string;
  cwd: string;
  shell: string;
  createdAt: number;
  attached: boolean;
  exited: { code: number } | null;
  /** Program sessions (v3): the agent launcher's label and agent id. */
  label?: string;
  agentId?: string;
  /** The session's process, for its foreground program (v3). */
  pid?: number;
  /** Identifies an explicitly handed-off TUI for discovery without retaining its lease token. */
  handoff?: { taskId: string; handoffId: string };
}

export const TERMINAL_HOST_DETACHED_HANDOFF_CREATE = "detached-handoff-create";

export type TerminalHostHelloRequest =
  | { t: "hello"; v: number; token: string }
  | { t: "hello"; v: number; clientNonce: string; proof: string };

export type TerminalHostRequest =
  | TerminalHostHelloRequest
  /** Frozen from version 2 on: ends the host; valid after `incompatible` or on an authenticated connection. */
  | { t: "terminate" }
  | {
      t: "create";
      rid: number;
      workspaceKey: string;
      cwd: string;
      cols: number;
      rows: number;
      shell: string;
      env: Record<string, string>;
      /** v3: a program session runs `shell` with these arguments instead of a login shell. */
      args?: string[];
      label?: string;
      agentId?: string;
    }
  | {
      /** Capability-gated launch; a version-2 host without this capability rejects it safely. */
      t: "createHandoff";
      rid: number;
      workspaceKey: string;
      cwd: string;
      cols: number;
      rows: number;
      shell: string;
      args: string[];
      env: Record<string, string>;
      handoff: { taskId: string; handoffId: string };
    }
  | { t: "list"; rid: number }
  | { t: "attach"; rid: number; id: string; observe?: boolean }
  /** Row 2696: a user's custom tab name, kept by the host so every window and a restart see it. */
  | { t: "rename"; rid: number; id: string; label?: string }
  | { t: "detach"; id: string }
  | { t: "input"; id: string; data: string }
  | { t: "resize"; id: string; cols: number; rows: number }
  | { t: "kill"; rid: number; id: string }
  | { t: "killAll"; rid: number };

export type TerminalHostMessage =
  | { t: "challenge"; nonce: string }
  | {
      t: "ready";
      pid: number;
      maxSessions: number;
      v?: number;
      capabilities?: string[];
      serverProof?: string;
    }
  /** Frozen from version 2 on: the reply to a hello with a valid token and another version. */
  | { t: "incompatible"; v: number; pid: number; serverProof?: string }
  | { t: "terminating" }
  | { t: "created"; rid: number; id: string; pid: number }
  | { t: "sessions"; rid: number; sessions: TerminalHostSessionInfo[] }
  | { t: "attached"; rid: number; id: string; scrollback: string; exited: { code: number } | null }
  | { t: "renamed"; rid: number; label?: string }
  | { t: "killed"; rid: number }
  | { t: "error"; rid?: number; message: string }
  | { t: "data"; id: string; data: string }
  | { t: "osc7577Resume"; id: string; payload: Osc7577ResumePayload }
  | { t: "exit"; id: string; code: number };

export interface TerminalHostPaths {
  dir: string;
  socket: string;
  /** On Windows, stores the random local named pipe path (`\\.\pipe\orvlet-th-<hex>`). */
  pipe: string;
  token: string;
  pid: string;
  log: string;
}

/** `<tmpdir>/orvlet-th-<uid>-<sha256(dataRoot)[:12]>`: one host per user and Orvlet data folder. */
export function resolveTerminalHostDir(dataRootDir: string, baseTmpDir: string = tmpdir()): string {
  const uid = typeof process.getuid === "function" ? process.getuid() : 0;
  const hash = createHash("sha256").update(dataRootDir).digest("hex").slice(0, 12);
  return join(baseTmpDir, `orvlet-th-${uid}-${hash}`);
}

export function terminalHostPaths(dir: string): TerminalHostPaths {
  return {
    dir,
    socket: join(dir, "host.sock"),
    pipe: join(dir, "pipe"),
    token: join(dir, "token"),
    pid: join(dir, "host.pid"),
    log: join(dir, "host.log"),
  };
}

/** Resolves the active IPC endpoint for a terminal host folder (Unix socket on POSIX, validated named pipe on Windows). */
export async function resolveTerminalHostEndpoint(
  dir: string,
  platform: NodeJS.Platform = process.platform,
): Promise<{ readonly endpoint: string; readonly requireHmac: boolean }> {
  const paths = terminalHostPaths(dir);
  if (platform === "win32") {
    const pipePath = (await readFile(paths.pipe, "utf8")).trim();
    if (!isValidWindowsNamedPipePath(pipePath)) {
      throw new Error("The Windows terminal host pipe address is missing or invalid.");
    }
    return { endpoint: pipePath, requireHmac: true };
  }
  return { endpoint: paths.socket, requireHmac: false };
}

/** Creates/verifies the private terminal-host folder (POSIX 0700 + uid; Windows NTFS ACL hardened + audited). */
export async function ensurePrivateTerminalHostDir(
  dir: string,
  options: { readonly hardenWindows?: boolean } = {},
): Promise<void> {
  await ensurePrivateDirectory(dir, { hardenWindows: options.hardenWindows === true });
}

/** Splits a byte stream into JSON lines; closes (returns false) on an oversized or invalid line. */
export function createLineDecoder(onMessage: (message: unknown) => void): {
  push(chunk: string): boolean;
} {
  let buffer = "";
  return {
    push(chunk: string) {
      buffer += chunk;
      if (buffer.length > TERMINAL_HOST_MAX_LINE_BYTES && !buffer.includes("\n")) return false;
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (line.length > TERMINAL_HOST_MAX_LINE_BYTES) return false;
        if (line.trim()) {
          let parsed: unknown;
          try {
            parsed = JSON.parse(line);
          } catch {
            return false;
          }
          onMessage(parsed);
        }
        newline = buffer.indexOf("\n");
      }
      return true;
    },
  };
}

export function encodeLine(message: TerminalHostMessage | TerminalHostRequest): string {
  return `${JSON.stringify(message)}\n`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const isInt = (value: unknown, min: number, max: number): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
const isStr = (value: unknown, max: number): value is string =>
  typeof value === "string" && value.length <= max;

/** Runtime validation of a client request (the host trusts nothing it reads from the socket). */
export function parseTerminalHostRequest(value: unknown): TerminalHostRequest | null {
  if (!isRecord(value) || typeof value.t !== "string") return null;
  switch (value.t) {
    case "hello": {
      if (!isInt(value.v, 0, 1000)) return null;
      if (typeof value.token === "string") {
        return isStr(value.token, 256) ? { t: "hello", v: value.v, token: value.token } : null;
      }
      if (
        typeof value.clientNonce === "string" &&
        typeof value.proof === "string" &&
        /^[a-f0-9]{32,128}$/u.test(value.clientNonce) &&
        /^[a-f0-9]{64}$/u.test(value.proof)
      ) {
        return { t: "hello", v: value.v, clientNonce: value.clientNonce, proof: value.proof };
      }
      return null;
    }
    case "create": {
      if (!isInt(value.rid, 0, Number.MAX_SAFE_INTEGER)) return null;
      if (!isStr(value.workspaceKey, 8192) || !isStr(value.cwd, 8192) || !isStr(value.shell, 4096))
        return null;
      if (!isInt(value.cols, 2, 1000) || !isInt(value.rows, 2, 1000)) return null;
      if (!isRecord(value.env)) return null;
      const env: Record<string, string> = {};
      for (const [key, entry] of Object.entries(value.env)) {
        if (typeof entry === "string" && key.length <= 1024 && !key.includes("=")) env[key] = entry;
      }
      let args: string[] | undefined;
      if (value.args !== undefined) {
        if (!Array.isArray(value.args) || value.args.length > MAX_PROGRAM_ARGS) return null;
        if (!value.args.every((arg) => isStr(arg, 8192))) return null;
        args = value.args as string[];
      }
      if (value.label !== undefined && !isStr(value.label, 200)) return null;
      if (
        value.agentId !== undefined &&
        (!isStr(value.agentId, 100) || !/^[a-z0-9._-]*$/u.test(value.agentId))
      )
        return null;
      return {
        t: "create",
        rid: value.rid,
        workspaceKey: value.workspaceKey,
        cwd: value.cwd,
        cols: value.cols,
        rows: value.rows,
        shell: value.shell,
        env,
        ...(args ? { args } : {}),
        ...(typeof value.label === "string" ? { label: sanitizeTerminalTitle(value.label) } : {}),
        ...(typeof value.agentId === "string" ? { agentId: value.agentId } : {}),
      };
    }
    case "createHandoff": {
      if (!isInt(value.rid, 0, Number.MAX_SAFE_INTEGER)) return null;
      if (!isStr(value.workspaceKey, 8192) || !isStr(value.cwd, 8192) || !isStr(value.shell, 4096))
        return null;
      if (!isInt(value.cols, 2, 1000) || !isInt(value.rows, 2, 1000)) return null;
      if (!Array.isArray(value.args) || value.args.length > 32) return null;
      const args: string[] = [];
      let argChars = 0;
      for (const arg of value.args) {
        if (!isStr(arg, 8192) || arg.includes("\0")) return null;
        argChars += arg.length;
        if (argChars > 65_536) return null;
        args.push(arg);
      }
      const handoff = value.handoff;
      if (!isRecord(value.env) || !isRecord(handoff)) return null;
      if (
        !isStr(handoff.taskId, 201) ||
        !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,200}$/u.test(handoff.taskId)
      )
        return null;
      if (
        !isStr(handoff.handoffId, 128) ||
        !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u.test(handoff.handoffId)
      )
        return null;
      if (!args.some((arg, index) => arg === "--resume" && args[index + 1] === handoff.taskId))
        return null;
      const env: Record<string, string> = {};
      for (const [key, entry] of Object.entries(value.env)) {
        if (typeof entry === "string" && key.length <= 1024 && !key.includes("=")) env[key] = entry;
      }
      return {
        t: "createHandoff",
        rid: value.rid,
        workspaceKey: value.workspaceKey,
        cwd: value.cwd,
        cols: value.cols,
        rows: value.rows,
        shell: value.shell,
        args,
        env,
        handoff: { taskId: handoff.taskId, handoffId: handoff.handoffId },
      };
    }
    case "terminate":
      return { t: "terminate" };
    case "list":
      return isInt(value.rid, 0, Number.MAX_SAFE_INTEGER) ? { t: "list", rid: value.rid } : null;
    case "attach":
      return isInt(value.rid, 0, Number.MAX_SAFE_INTEGER) && isStr(value.id, 128)
        ? { t: "attach", rid: value.rid, id: value.id, ...(value.observe === true ? { observe: true } : {}) }
        : null;
    case "rename":
      return isInt(value.rid, 0, Number.MAX_SAFE_INTEGER) && isStr(value.id, 128)
        && (value.label === undefined || isStr(value.label, 200))
        ? { t: "rename", rid: value.rid, id: value.id, ...(typeof value.label === "string" ? { label: sanitizeTerminalTitle(value.label) } : {}) }
        : null;
    case "detach":
      return isStr(value.id, 128) ? { t: "detach", id: value.id } : null;
    case "input":
      return isStr(value.id, 128) && isStr(value.data, TERMINAL_HOST_MAX_LINE_BYTES)
        ? { t: "input", id: value.id, data: value.data }
        : null;
    case "resize":
      return isStr(value.id, 128) && isInt(value.cols, 2, 1000) && isInt(value.rows, 2, 1000)
        ? { t: "resize", id: value.id, cols: value.cols, rows: value.rows }
        : null;
    case "kill":
      return isInt(value.rid, 0, Number.MAX_SAFE_INTEGER) && isStr(value.id, 128)
        ? { t: "kill", rid: value.rid, id: value.id }
        : null;
    case "killAll":
      return isInt(value.rid, 0, Number.MAX_SAFE_INTEGER) ? { t: "killAll", rid: value.rid } : null;
    default:
      return null;
  }
}
