// Drives an external ACP agent's own sign-in from Settings (specs/external-agents.md, "Sign-in", row 3097). The Host starts the
// agent only to read its `authMethods` and run `authenticate { methodId }`; success is reported only after the agent answers.
// A browser or device-code method shows the URL or code the agent prints (it opens nothing itself); a terminal method shows the
// exact command line to run in an Orvlet terminal. Credentials stay in the agent's own store: Orvlet keeps none, logs none and
// never invents an account. One state object per session; Cancel stops the agent; Retry starts the method again.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import {
  ACP_SCHEMA_VERSION_V135,
  acpAuthLogoutRequestSchema,
  acpAuthMethodTerminalSchema,
} from "@orvlet/shared/dec2026-acp-v135";

export type AgentSignInPhase = "ready" | "waiting" | "signedIn" | "failed" | "cancelled";

export interface AgentSignInMethod {
  id: string;
  name: string;
  description?: string;
  /** `terminal` methods carry the command line to run in a terminal; `browser` shows what the agent prints; `agent` just asks. */
  kind: "agent" | "browser" | "terminal";
  /** Terminal methods only: the agent command and the method's own arguments. */
  commandLine?: string;
  /** Terminal methods only: the method's own arguments (the command is the agent's own executable). */
  args?: string[];
  /** ACP v1.35: whether this auth method supports `auth/logout` (absent on legacy v1.23 methods). */
  supportsLogout?: boolean;
}

export interface AgentSignInState {
  sessionId: string;
  agentTitle: string;
  methods: AgentSignInMethod[];
  phase: AgentSignInPhase;
  methodId?: string;
  /** Links the agent printed while waiting (an HTTPS URL to open in the browser). */
  urls: string[];
  /** Short codes the agent printed (device codes such as ABCD-EFGH). */
  codes: string[];
  /** The agent's own message after a failure, cancel or sign-out. */
  message?: string;
  /** Whether the agent announced a sign-out of its own. */
  canSignOut: boolean;
}

export interface AgentSignInLaunch {
  title: string;
  command: string;
  args: readonly string[];
  env: Record<string, string>;
  cwd?: string;
}

const URL_PATTERN = /https:\/\/[^\s"'<>)\]]+/gu;
const CODE_PATTERN = /\b[A-Z0-9]{4}-[A-Z0-9]{4,5}\b/gu;
const START_TIMEOUT_MS = 20_000;
const SIGN_IN_TIMEOUT_MS = 10 * 60_000;
const MAX_HINTS = 5;

interface Session {
  state: AgentSignInState;
  child: ChildProcessWithoutNullStreams;
  pending: Map<number, { resolve(value: unknown): void; reject(error: Error): void }>;
  nextId: number;
  cancel: AbortController | null;
  launch: AgentSignInLaunch;
  logoutProtocol: "auth/logout" | "logout";
  v135MethodIds: Set<string>;
}

const SAFE_TERMINAL_SUBCOMMAND = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/u;
const CONTROL_CHAR = /\p{Cc}/u;

/** Pins terminal launch execution to Orvlet's resolved executable; refuses arbitrary wire paths or control chars. */
function resolveTerminalMethodArgs(
  executable: string,
  command: string,
  args: readonly string[],
): string[] | null {
  if (CONTROL_CHAR.test(command) || args.some((arg) => CONTROL_CHAR.test(arg))) return null;
  const trimmed = command.trim();
  if (!trimmed) return null;
  if (trimmed === executable || trimmed === basename(executable)) return [...args];
  if (!SAFE_TERMINAL_SUBCOMMAND.test(trimmed)) return null;
  return [trimmed, ...args];
}

function rpcError(raw: unknown): Error {
  const record = (raw ?? {}) as { message?: unknown; code?: unknown };
  const text = typeof record.message === "string" && record.message.trim() ? record.message.trim() : "The agent refused.";
  return new Error(text);
}

function methodsOf(
  result: unknown,
  executable: string,
): { methods: AgentSignInMethod[]; v135MethodIds: Set<string> } {
  const methods: AgentSignInMethod[] = [];
  const v135MethodIds = new Set<string>();
  const raw = (result as { authMethods?: unknown } | null)?.authMethods;
  for (const item of Array.isArray(raw) ? raw : []) {
    const method = (item ?? {}) as Record<string, unknown>;
    const isV135TerminalShape =
      method.type === "terminal" &&
      ("methodId" in method || "displayName" in method || "command" in method);
    if (isV135TerminalShape) {
      const parsed = acpAuthMethodTerminalSchema.safeParse(method);
      if (!parsed.success) continue;
      if (CONTROL_CHAR.test(parsed.data.displayName) || CONTROL_CHAR.test(parsed.data.methodId)) continue;
      const launchArgs = resolveTerminalMethodArgs(executable, parsed.data.command, parsed.data.args);
      if (!launchArgs) continue;
      methods.push({
        id: parsed.data.methodId,
        name: parsed.data.displayName,
        kind: "terminal",
        commandLine: [executable, ...launchArgs].join(" "),
        args: launchArgs,
        supportsLogout: parsed.data.supportsLogout,
      });
      v135MethodIds.add(parsed.data.methodId);
      continue;
    }
    const id = typeof method.id === "string" ? method.id : "";
    if (!id) continue;
    const args = Array.isArray(method.args)
      ? method.args.filter((arg): arg is string => typeof arg === "string" && !CONTROL_CHAR.test(arg))
      : [];
    const terminal = method.type === "terminal";
    const name = typeof method.name === "string" && method.name ? method.name : id;
    const description = typeof method.description === "string" && method.description ? method.description : undefined;
    methods.push({
      id,
      name,
      ...(description ? { description } : {}),
      kind: terminal ? "terminal" : method.type === "agent" ? "agent" : "browser",
      ...(terminal ? { commandLine: [executable, ...args].join(" "), args } : {}),
    });
  }
  return { methods, v135MethodIds };
}

function detectLogoutCapability(
  initialized: unknown,
  v135MethodIds: ReadonlySet<string>,
  methods: readonly AgentSignInMethod[],
): { canSignOut: boolean; logoutProtocol: "auth/logout" | "logout" } {
  const record = (initialized ?? {}) as {
    protocolVersion?: unknown;
    _meta?: { acpSchemaVersion?: unknown; orvlet?: { acpSchemaVersion?: unknown } };
    agentCapabilities?: {
      auth?: { logout?: unknown };
      schemaVersion?: unknown;
      _meta?: { acpSchemaVersion?: unknown };
    };
  };
  const logout = record.agentCapabilities?.auth?.logout;
  const advertised = logout !== undefined && logout !== false && logout !== null;
  if (!advertised) return { canSignOut: false, logoutProtocol: "logout" };
  const hasLogoutCapableMethod =
    methods.length === 0 || methods.some((method) => method.supportsLogout !== false);
  const logoutObj =
    typeof logout === "object" && logout !== null ? (logout as Record<string, unknown>) : undefined;
  const usesV135 =
    logoutObj?.method === "auth/logout" ||
    logoutObj?.schemaVersion === ACP_SCHEMA_VERSION_V135 ||
    logoutObj?.v135 === true ||
    record.agentCapabilities?.schemaVersion === ACP_SCHEMA_VERSION_V135 ||
    record.agentCapabilities?._meta?.acpSchemaVersion === ACP_SCHEMA_VERSION_V135 ||
    record._meta?.acpSchemaVersion === ACP_SCHEMA_VERSION_V135 ||
    record._meta?.orvlet?.acpSchemaVersion === ACP_SCHEMA_VERSION_V135 ||
    record.protocolVersion === 2 ||
    v135MethodIds.size > 0;
  return {
    canSignOut: usesV135 ? methods.some((method) => method.supportsLogout !== false) : hasLogoutCapableMethod,
    logoutProtocol: usesV135 ? "auth/logout" : "logout",
  };
}

export function createAgentSignInManager(options: { startTimeoutMs?: number } = {}) {
  const sessions = new Map<string, Session>();

  const addHints = (session: Session, text: string) => {
    for (const url of text.match(URL_PATTERN) ?? []) if (!session.state.urls.includes(url) && session.state.urls.length < MAX_HINTS) session.state.urls.push(url);
    for (const code of text.match(CODE_PATTERN) ?? []) if (!session.state.codes.includes(code) && session.state.codes.length < MAX_HINTS) session.state.codes.push(code);
  };

  const request = (session: Session, method: string, params: unknown, timeoutMs: number): Promise<unknown> =>
    new Promise((resolve, reject) => {
      const id = session.nextId++;
      const timer = setTimeout(() => {
        session.pending.delete(id);
        reject(new Error("The agent did not answer in time."));
      }, timeoutMs);
      timer.unref?.();
      session.pending.set(id, {
        resolve: (value) => { clearTimeout(timer); resolve(value); },
        reject: (error) => { clearTimeout(timer); reject(error); },
      });
      session.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });

  const closeSession = (session: Session) => {
    session.cancel?.abort();
    for (const waiter of session.pending.values()) waiter.reject(new Error("The agent was stopped."));
    session.pending.clear();
    if (!session.child.killed) session.child.kill("SIGTERM");
  };

  const view = (session: Session): AgentSignInState => ({ ...session.state, methods: [...session.state.methods], urls: [...session.state.urls], codes: [...session.state.codes] });

  const open = async (launch: AgentSignInLaunch): Promise<AgentSignInState> => {
    const child = spawn(launch.command, [...launch.args], { env: launch.env, ...(launch.cwd ? { cwd: launch.cwd } : {}), stdio: ["pipe", "pipe", "pipe"] });
    const sessionId = randomUUID();
    const session: Session = {
      state: { sessionId, agentTitle: launch.title, methods: [], phase: "ready", urls: [], codes: [], canSignOut: false },
      child, pending: new Map(), nextId: 1, cancel: null, launch, logoutProtocol: "logout", v135MethodIds: new Set(),
    };
    let buffered = "";
    child.stdout.on("data", (chunk: Buffer) => {
      buffered += chunk.toString("utf8");
      for (let at = buffered.indexOf("\n"); at >= 0; at = buffered.indexOf("\n")) {
        const line = buffered.slice(0, at).trim();
        buffered = buffered.slice(at + 1);
        if (!line) continue;
        let message: { id?: number; result?: unknown; error?: unknown; method?: string; params?: unknown };
        try { message = JSON.parse(line) as typeof message; } catch { continue; }
        if (typeof message.id === "number" && !message.method) {
          const waiter = session.pending.get(message.id);
          session.pending.delete(message.id);
          if (message.error !== undefined) waiter?.reject(rpcError(message.error));
          else waiter?.resolve(message.result);
        } else if (message.method) {
          // Notifications and agent requests: text in them (a link, a device code) is shown; requests get an empty refusal.
          addHints(session, JSON.stringify(message.params ?? ""));
          if (typeof message.id === "number") child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Not supported while signing in." } })}\n`);
        }
      }
    });
    child.stderr.on("data", (chunk: Buffer) => addHints(session, chunk.toString("utf8")));
    child.on("error", (error) => { for (const waiter of session.pending.values()) waiter.reject(error); session.pending.clear(); });
    child.on("exit", () => { for (const waiter of session.pending.values()) waiter.reject(new Error("The agent stopped.")); session.pending.clear(); });
    try {
      const initialized = await request(session, "initialize", { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "orvlet", version: "settings" } }, options.startTimeoutMs ?? START_TIMEOUT_MS);
      const parsedMethods = methodsOf(initialized, launch.command);
      session.state.methods = parsedMethods.methods;
      session.v135MethodIds = parsedMethods.v135MethodIds;
      const logoutInfo = detectLogoutCapability(initialized, parsedMethods.v135MethodIds, parsedMethods.methods);
      session.state.canSignOut = logoutInfo.canSignOut;
      session.logoutProtocol = logoutInfo.logoutProtocol;
    } catch (error) {
      closeSession(session);
      throw new Error(`Could not start ${launch.title}: ${error instanceof Error ? error.message : String(error)}`);
    }
    sessions.set(sessionId, session);
    return view(session);
  };

  const get = (sessionId: string): Session => {
    const session = sessions.get(sessionId);
    if (!session) throw new Error("That sign-in is no longer open. Start it again.");
    return session;
  };

  return {
    open,
    state: (sessionId: string): AgentSignInState => view(get(sessionId)),
    /** Starts one method and returns at once; poll `state`. Success is set only after the agent answers. */
    authenticate(sessionId: string, methodId: string): AgentSignInState {
      const session = get(sessionId);
      const method = session.state.methods.find((candidate) => candidate.id === methodId);
      if (!method) throw new Error(`${session.state.agentTitle} offers no sign-in method named ${methodId}.`);
      if (session.state.phase === "waiting") throw new Error("A sign-in is already waiting.");
      session.state = { ...session.state, phase: "waiting", methodId, urls: [], codes: [] };
      delete session.state.message;
      const cancel = new AbortController();
      session.cancel = cancel;
      void request(session, "authenticate", { methodId }, SIGN_IN_TIMEOUT_MS).then(
        () => { if (!cancel.signal.aborted) session.state = { ...session.state, phase: "signedIn", message: `${session.state.agentTitle} confirmed the sign-in.` }; },
        (error: unknown) => { if (!cancel.signal.aborted) session.state = { ...session.state, phase: "failed", message: error instanceof Error ? error.message : String(error) }; },
      );
      return view(session);
    },
    /** Cancel: stops the wait and the agent; the session is closed. */
    cancel(sessionId: string): AgentSignInState {
      const session = get(sessionId);
      session.cancel?.abort();
      session.state = { ...session.state, phase: "cancelled", message: "Sign-in was cancelled." };
      const final = view(session);
      closeSession(session);
      sessions.delete(sessionId);
      return final;
    },
    /** What a terminal method runs: the agent's own executable with the method's arguments and the same scrubbed environment. */
    terminalCommand(sessionId: string, methodId: string): { file: string; args: string[]; env: Record<string, string>; title: string } {
      const session = get(sessionId);
      const method = session.state.methods.find((candidate) => candidate.id === methodId);
      if (!method || method.kind !== "terminal") throw new Error(`${session.state.agentTitle} has no terminal sign-in method named ${methodId}.`);
      return { file: session.launch.command, args: [...(method.args ?? [])], env: session.launch.env, title: `${session.state.agentTitle} sign-in` };
    },
    /** The agent's own sign-out, when it announced one (ACP v1.35 `auth/logout` or legacy `logout`). */
    async signOut(
      sessionId: string,
      signOutOptions?: { methodId?: string; revokeRemoteSession?: boolean },
    ): Promise<AgentSignInState> {
      const session = get(sessionId);
      if (!session.state.canSignOut) throw new Error(`${session.state.agentTitle} has no sign-out Orvlet can call. Sign out with its own tool.`);
      const requestedMethodId = signOutOptions?.methodId ?? session.state.methodId;
      if (requestedMethodId) {
        const selectedMethod = session.state.methods.find((candidate) => candidate.id === requestedMethodId);
        if (signOutOptions?.methodId && !selectedMethod) {
          throw new Error(`${session.state.agentTitle} offers no sign-in method named ${requestedMethodId}.`);
        }
        if (selectedMethod?.supportsLogout === false) {
          throw new Error(`${session.state.agentTitle} does not support sign-out for ${selectedMethod.name}.`);
        }
      }
      const useV135 =
        session.logoutProtocol === "auth/logout" ||
        (requestedMethodId !== undefined && session.v135MethodIds.has(requestedMethodId));
      if (useV135) {
        const targetMethodId =
          requestedMethodId ??
          session.state.methods.find((candidate) => candidate.supportsLogout !== false)?.id;
        if (!targetMethodId) {
          throw new Error(`${session.state.agentTitle} has no sign-out method Orvlet can call. Sign out with its own tool.`);
        }
        const logoutReq = acpAuthLogoutRequestSchema.parse({
          method: "auth/logout",
          params: {
            methodId: targetMethodId,
            revokeRemoteSession: signOutOptions?.revokeRemoteSession ?? true,
          },
        });
        await request(session, logoutReq.method, logoutReq.params, 30_000);
      } else {
        await request(session, "logout", {}, 30_000);
      }
      session.state = { ...session.state, phase: "ready", message: `${session.state.agentTitle} signed out.`, urls: [], codes: [] };
      return view(session);
    },
    close(sessionId: string): void {
      const session = sessions.get(sessionId);
      if (!session) return;
      closeSession(session);
      sessions.delete(sessionId);
    },
    closeAll(): void {
      for (const session of sessions.values()) closeSession(session);
      sessions.clear();
    },
  };
}

export type AgentSignInManager = ReturnType<typeof createAgentSignInManager>;
