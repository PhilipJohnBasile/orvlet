/**
 * The Local Host's connection to the terminal host (specs/persistent-terminals.md). Only the
 * terminal service uses it; the renderer never sees the socket or the token.
 */
import { spawn } from "node:child_process";
import { lstat, readFile } from "node:fs/promises";
import type { Osc7577ResumePayload } from "@orvlet/shared/cli-and-ops/terminal-osc7577-and-notices";
import { validateOsc7577ResumePayload } from "../osc7577StreamInterceptor.js";
import {
  probeTerminalHostForAdmissionWithConnector,
  terminalSessionsForAdmission,
} from "./terminalHostAdmission.js";
import { createTerminalHostClientAuthState } from "./terminalHostAuth.js";
import {
  TerminalHostIncompatibleError,
  openTerminalHostSocket,
  terminateIncompatibleTerminalHost,
} from "./terminalHostHandshake.js";
import {
  TERMINAL_HOST_DETACHED_HANDOFF_CREATE,
  TERMINAL_HOST_ENV,
  TERMINAL_HOST_PROTOCOL_VERSION,
  clampTerminalHostSize,
  createLineDecoder,
  encodeLine,
  ensurePrivateTerminalHostDir,
  resolveTerminalHostEndpoint,
  terminalHostPaths,
  type TerminalHostMessage,
  type TerminalHostRequest,
  type TerminalHostSessionInfo,
} from "./terminalHostProtocol.js";

const CONNECT_TIMEOUT_MS = 2_000;
export {
  TerminalHostIncompatibleError,
  terminateIncompatibleTerminalHost,
  terminalSessionsForAdmission,
};
const START_WAIT_MS = 3_000;
const REQUEST_TIMEOUT_MS = 10_000;

/** How the Local Host starts the terminal host process (desktop injects Electron-as-Node). */
export interface TerminalHostLauncher {
  command: string;
  args: string[];
  env?: Record<string, string>;
}

export interface TerminalHostClient {
  readonly hostPid: number;
  /** True only when the connected host advertised safe program launches during the v2 handshake. */
  readonly supportsDetachedHandoffCreate: boolean;
  createHandoff(params: {
    workspaceKey: string;
    cwd: string;
    cols: number;
    rows: number;
    shell: string;
    args: string[];
    env: Record<string, string>;
    handoff: { taskId: string; handoffId: string };
  }): Promise<{ id: string; pid: number }>;
  create(params: {
    workspaceKey: string;
    cwd: string;
    cols: number;
    rows: number;
    shell: string;
    env: Record<string, string>;
    /** v3 program session (specs/herd.md, "Persistent agent panes"). */
    args?: string[];
    label?: string;
    agentId?: string;
  }): Promise<{ id: string; pid: number }>;
  list(options?: { strict?: boolean }): Promise<TerminalHostSessionInfo[]>;
  attach(id: string): Promise<{ scrollback: string; exited: { code: number } | null }>;
  /** Row 2696: a read-only view of a terminal another window owns (no input or resize is accepted). */
  observe(id: string): Promise<{ scrollback: string; exited: { code: number } | null }>;
  /** Row 2696: keeps the user's tab name in the host; an empty label clears it. */
  rename(id: string, label: string): Promise<string | null>;
  detach(id: string): void;
  input(id: string, data: string): void;
  resize(id: string, cols: number, rows: number): void;
  kill(id: string): Promise<void>;
  killAll(): Promise<void>;
  onData(listener: (id: string, data: string) => void): () => void;
  onOsc7577Resume(listener: (id: string, payload: Osc7577ResumePayload) => void): () => void;
  onExit(listener: (id: string, code: number) => void): () => void;
  onClose(listener: () => void): () => void;
  readonly closed: boolean;
  close(): void;
}

type PendingReply = {
  resolve: (message: TerminalHostMessage) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
};
type OutgoingRequest = TerminalHostRequest extends infer R
  ? R extends { rid: number }
    ? Omit<R, "rid">
    : never
  : never;

export async function connectOnce(
  dir: string,
  options: { readonly requireHmac?: boolean } = {},
): Promise<TerminalHostClient> {
  const paths = terminalHostPaths(dir);
  // Probing must not create the folder: only starting a host does.
  await lstat(dir);
  await ensurePrivateTerminalHostDir(dir);
  const resolved = await resolveTerminalHostEndpoint(dir);
  const requireHmac = options.requireHmac === true || resolved.requireHmac;
  const token = (await readFile(paths.token, "utf8")).trim();
  const socket = await openTerminalHostSocket(resolved.endpoint);
  socket.setEncoding("utf8");

  let nextRid = 1;
  let closed = false;
  let hostPid = 0;
  let supportsDetachedHandoffCreate = false;
  const pending = new Map<number, PendingReply>();
  const dataListeners = new Set<(id: string, data: string) => void>();
  const osc7577ResumeListeners = new Set<(id: string, payload: Osc7577ResumePayload) => void>();
  const exitListeners = new Set<(id: string, code: number) => void>();
  const closeListeners = new Set<() => void>();
  let readyResolve: ((pid: number) => void) | null = null;
  let incompatibleReject: ((version: number, pid: number) => void) | null = null;
  let authErrorReject: ((error: Error) => void) | null = null;
  const auth = createTerminalHostClientAuthState(token, requireHmac);

  const handleMessage = (raw: unknown) => {
    const message = raw as TerminalHostMessage;
    if (!message || typeof message !== "object") return;
    switch (message.t) {
      case "challenge": {
        const reply = auth.answerChallenge(message.nonce);
        if (!reply) {
          socket.destroy();
          authErrorReject?.(new Error("The terminal host sent an invalid HMAC challenge."));
          return;
        }
        if (!closed) socket.write(encodeLine(reply));
        return;
      }
      case "ready":
        if (!auth.verifyServerProof(message.serverProof)) {
          socket.destroy();
          authErrorReject?.(new Error("The terminal host failed mutual HMAC authentication."));
          return;
        }
        if (message.v !== undefined && message.v !== TERMINAL_HOST_PROTOCOL_VERSION) {
          incompatibleReject?.(message.v, message.pid);
          return;
        }
        hostPid = message.pid;
        supportsDetachedHandoffCreate =
          Array.isArray(message.capabilities) &&
          message.capabilities.includes(TERMINAL_HOST_DETACHED_HANDOFF_CREATE);
        readyResolve?.(message.pid);
        return;
      case "incompatible":
        if (!auth.verifyServerProof(message.serverProof)) {
          socket.destroy();
          authErrorReject?.(new Error("The terminal host failed mutual HMAC authentication."));
          return;
        }
        incompatibleReject?.(message.v, message.pid);
        return;
      case "data":
        for (const listener of dataListeners) listener(message.id, message.data);
        return;
      case "osc7577Resume": {
        const validated = typeof message.id === "string" ? validateOsc7577ResumePayload(message.payload) : null;
        if (validated) for (const listener of osc7577ResumeListeners) listener(message.id, validated);
        return;
      }
      case "exit":
        for (const listener of exitListeners) listener(message.id, message.code);
        return;
      default: {
        const rid = "rid" in message ? message.rid : undefined;
        if (typeof rid !== "number") return;
        const reply = pending.get(rid);
        if (!reply) return;
        pending.delete(rid);
        clearTimeout(reply.timer);
        if (message.t === "error") reply.reject(new Error(message.message));
        else reply.resolve(message);
      }
    }
  };
  const decoder = createLineDecoder(handleMessage);
  socket.on("data", (chunk: string) => {
    if (!decoder.push(chunk)) socket.destroy();
  });
  socket.on("error", () => undefined);
  socket.on("close", () => {
    closed = true;
    for (const reply of pending.values()) {
      clearTimeout(reply.timer);
      reply.reject(new Error("The terminal host connection closed."));
    }
    pending.clear();
    for (const listener of closeListeners) listener();
  });

  const write = (message: TerminalHostRequest) => {
    if (!closed) socket.write(encodeLine(message));
  };
  const request = (message: OutgoingRequest): Promise<TerminalHostMessage> =>
    new Promise((resolve, reject) => {
      if (closed) {
        reject(new Error("The terminal host connection closed."));
        return;
      }
      const rid = nextRid++;
      const timer = setTimeout(() => {
        pending.delete(rid);
        reject(new Error("The terminal host did not answer in time."));
      }, REQUEST_TIMEOUT_MS);
      pending.set(rid, { resolve, reject, timer });
      write({ ...message, rid } as TerminalHostRequest);
    });

  // Version handshake: `ready` (same version), `incompatible` (another version that knows the
  // handshake) or a close without a reply (the pre-handshake version, or a host that answers nothing).
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new TerminalHostIncompatibleError(null, null));
    }, CONNECT_TIMEOUT_MS);
    readyResolve = () => {
      clearTimeout(timer);
      resolve();
    };
    incompatibleReject = (version, pid) => {
      clearTimeout(timer);
      socket.destroy();
      reject(new TerminalHostIncompatibleError(version, pid));
    };
    authErrorReject = (error) => {
      clearTimeout(timer);
      reject(error);
    };
    socket.once("close", () => {
      clearTimeout(timer);
      reject(new TerminalHostIncompatibleError(null, null));
    });
    if (!requireHmac) {
      write({ t: "hello", v: TERMINAL_HOST_PROTOCOL_VERSION, token });
    }
  });

  return {
    get hostPid() {
      return hostPid;
    },
    get supportsDetachedHandoffCreate() {
      return supportsDetachedHandoffCreate;
    },
    get closed() {
      return closed;
    },
    async create(params) {
      const reply = await request({
        t: "create",
        ...params,
        cols: clampTerminalHostSize(params.cols),
        rows: clampTerminalHostSize(params.rows),
      });
      if (reply.t !== "created") throw new Error("Unexpected terminal host reply.");
      return { id: reply.id, pid: reply.pid };
    },
    async createHandoff(params) {
      if (!supportsDetachedHandoffCreate) {
        throw new Error("This terminal host cannot keep task handoffs running after quit.");
      }
      const reply = await request({
        t: "createHandoff",
        ...params,
        cols: clampTerminalHostSize(params.cols),
        rows: clampTerminalHostSize(params.rows),
      });
      if (reply.t !== "created") throw new Error("Unexpected terminal host reply.");
      return { id: reply.id, pid: reply.pid };
    },
    async list(options) {
      const reply = await request({ t: "list" });
      if (options?.strict) return terminalSessionsForAdmission(reply);
      return reply.t === "sessions" ? reply.sessions : [];
    },
    async attach(id) {
      const reply = await request({ t: "attach", id });
      if (reply.t !== "attached") throw new Error("Unexpected terminal host reply.");
      return { scrollback: reply.scrollback, exited: reply.exited };
    },
    async observe(id) {
      const reply = await request({ t: "attach", id, observe: true });
      if (reply.t !== "attached") throw new Error("Unexpected terminal host reply.");
      return { scrollback: reply.scrollback, exited: reply.exited };
    },
    async rename(id, label) {
      const reply = await request({ t: "rename", id, label });
      if (reply.t !== "renamed") throw new Error("Unexpected terminal host reply.");
      return reply.label ?? null;
    },
    detach(id) {
      write({ t: "detach", id });
    },
    input(id, data) {
      write({ t: "input", id, data });
    },
    resize(id, cols, rows) {
      write({
        t: "resize",
        id,
        cols: clampTerminalHostSize(cols),
        rows: clampTerminalHostSize(rows),
      });
    },
    async kill(id) {
      await request({ t: "kill", id });
    },
    async killAll() {
      await request({ t: "killAll" }).catch(() => undefined);
    },
    onData(listener) { dataListeners.add(listener); return () => dataListeners.delete(listener); },
    onOsc7577Resume(listener) { osc7577ResumeListeners.add(listener); return () => osc7577ResumeListeners.delete(listener); },
    onExit(listener) { exitListeners.add(listener); return () => exitListeners.delete(listener); },
    onClose(listener) { closeListeners.add(listener); return () => closeListeners.delete(listener); },
    close() {
      socket.end();
      socket.destroy();
    },
  };
}

/** Connects to a running host of this version; null when none answers (or it is incompatible). Never starts one. */
export async function probeTerminalHost(dir: string): Promise<TerminalHostClient | null> {
  const result = await probeTerminalHostDetailed(dir);
  return result.kind === "connected" ? result.client : null;
}

export type TerminalHostProbe =
  | { kind: "connected"; client: TerminalHostClient }
  | { kind: "incompatible"; error: TerminalHostIncompatibleError }
  | { kind: "none" };

/** Like probeTerminalHost, and also reports a host of another protocol version. */
export async function probeTerminalHostDetailed(dir: string): Promise<TerminalHostProbe> {
  try {
    return { kind: "connected", client: await connectOnce(dir) };
  } catch (error) {
    if (error instanceof TerminalHostIncompatibleError) return { kind: "incompatible", error };
    return { kind: "none" };
  }
}

/** Strict read-only admission: unknown token/socket/pipe/handshake errors never mean absence. */
export async function probeTerminalHostForAdmission(dir: string): Promise<TerminalHostProbe> {
  return probeTerminalHostForAdmissionWithConnector(dir, (targetDir) => connectOnce(targetDir));
}

/** Ends the terminal host of this folder, whatever its protocol version. Returns whether a host was running. */
export async function endTerminalHost(dir: string, client?: TerminalHostClient | null): Promise<boolean> {
  if (client && !client.closed) { await client.killAll(); client.close(); return true; }
  const probe = await probeTerminalHostDetailed(dir);
  if (probe.kind === "none") return false;
  if (probe.kind === "connected") { await probe.client.killAll(); probe.client.close(); return true; }
  await terminateIncompatibleTerminalHost(dir, probe.error);
  return true;
}

/** Starts the host process detached. It outlives this process on purpose (spec: Ownership). */
export function spawnTerminalHostProcess(
  launcher: TerminalHostLauncher,
  dir: string,
  baseEnv: NodeJS.ProcessEnv,
  limits: { idleMs?: number; emptyExitMs?: number; maxSessions?: number; maxAgentSessions?: number } = {},
): void {
  const env: NodeJS.ProcessEnv = { ...baseEnv, ...launcher.env, [TERMINAL_HOST_ENV.dir]: dir };
  if (limits.idleMs) env[TERMINAL_HOST_ENV.idleMs] = String(limits.idleMs);
  if (limits.emptyExitMs) env[TERMINAL_HOST_ENV.emptyExitMs] = String(limits.emptyExitMs);
  if (limits.maxSessions) env[TERMINAL_HOST_ENV.maxSessions] = String(limits.maxSessions);
  if (limits.maxAgentSessions) env[TERMINAL_HOST_ENV.maxAgentSessions] = String(limits.maxAgentSessions);
  const child = spawn(launcher.command, launcher.args, { detached: true, stdio: "ignore", env, cwd: dir });
  child.on("error", () => undefined);
  child.unref();
}

/** Connects, starting the host when nothing answers, and waits up to 3 s for it. */
export async function connectOrStartTerminalHost(options: {
  dir: string;
  launcher: TerminalHostLauncher;
  env: NodeJS.ProcessEnv;
  limits?: { idleMs?: number; emptyExitMs?: number; maxSessions?: number; maxAgentSessions?: number };
}): Promise<TerminalHostClient> {
  const existing = await probeTerminalHostDetailed(options.dir);
  if (existing.kind === "connected") return existing.client;
  if (existing.kind === "incompatible") {
    // A newer host belongs to a newer Orvlet that may still be using it: it is not ended here.
    if (existing.error.newer) throw existing.error;
    // An older host cannot serve this client (its shells cannot be reattached); end it and start ours.
    await terminateIncompatibleTerminalHost(options.dir, existing.error);
  }
  await ensurePrivateTerminalHostDir(options.dir, { hardenWindows: true });
  spawnTerminalHostProcess(options.launcher, options.dir, options.env, options.limits);
  const deadline = Date.now() + START_WAIT_MS;
  let lastError: unknown = null;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    try {
      return await connectOnce(options.dir);
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error(
    `The terminal host did not start: ${lastError instanceof Error ? lastError.message : "no answer"}`,
  );
}
