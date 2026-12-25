import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { rm } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserControlPort, Logger, McpServerConfig, TraceContext } from "@orvlet/contracts";
import {
  browserSiteLeftMessage,
  checkBrowserCommandUnderSiteGrant,
  getBrowserSiteActivity,
  loadBrowserAgentPermissions,
  loadWebDomainPolicy,
  type BrowserSiteActivity,
} from "@orvlet/core";
import {
  evaluateWebDomainPolicy,
  isWebDomainPolicyActive,
  type WebDomainPolicy,
} from "@orvlet/shared/web-domain-policy";
import {
  NODE_REPL_BROWSER_BROKER_SOCKET_ENV,
  NODE_REPL_BROWSER_BROKER_TOKEN_ENV,
  nodeReplBrowserBrokerRequestSchema,
  type NodeReplBrowserBrokerRequest,
  type NodeReplBrowserBrokerResponse,
} from "@orvlet/shared";
import { executeWithAccountActionApproval } from "./node-repl-browser-account-action.js";
import { enforceBrowserAgentPermission, reviewExternalWriteStep } from "./node-repl-browser-agent-permissions.js";
import { ApprovalReviewerSettingsReader } from "../orvlet-protocol/approval-reviewer-settings.js";

const NODE_REPL_MCP_SERVER_NAME = "node_repl";
const MAX_REQUEST_BYTES = 1024 * 1024;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const browserScopeDiagnosticSalt =
  process.env.ORVLET_BROWSER_SCOPE_DIAGNOSTIC_KEY ?? randomBytes(32);

function browserScopeFingerprint(value: string | undefined): string | null {
  if (value === undefined) return null;
  return createHmac("sha256", browserScopeDiagnosticSalt).update(value).digest("hex").slice(0, 16);
}

export interface NodeReplBrowserBroker {
  close(): Promise<void>;
  ready: Promise<void>;
  socketPath: string;
  token: string;
}

export function createNodeReplBrowserBroker(input: {
  browserControlPort: BrowserControlPort;
  logger: Logger;
  platform?: NodeJS.Platform | string;
  /** Per-task browser origin tracking and site-grant guard; defaults to the process registry. */
  browserSiteActivity?: BrowserSiteActivity;
}): NodeReplBrowserBroker {
  const socketPath = createSocketPath(input.platform ?? process.platform);
  const token = randomBytes(32).toString("hex");
  const server = createServer((socket) => {
    handleSocket(socket, {
      ...input,
      browserSiteActivity: input.browserSiteActivity ?? getBrowserSiteActivity(),
      token,
    }).catch((error) => {
      input.logger.warn("Node REPL browser broker request failed", {
        event: "node_repl.browser_broker.request.failed",
        error: error instanceof Error ? error.message : String(error),
      });
    });
  });
  server.on("error", (error) => {
    input.logger.error("Node REPL browser broker failed", error, {
      event: "node_repl.browser_broker.failed",
    });
  });
  server.listen(socketPath);
  server.unref();
  const ready = new Promise<void>((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });

  return {
    ready,
    socketPath,
    token,
    close: async () => {
      // createOrvletApp is a synchronous factory; a close with a very short lifecycle may occur before the listen callback;
      // Directly inspecting server.listening will then be linked to a successful socket.
      await ready.catch(() => undefined);
      await closeServer(server);
      await rm(socketPath, { force: true });
    },
  };
}

export function injectNodeReplBrowserBroker(
  servers: Record<string, McpServerConfig>,
  broker: NodeReplBrowserBroker | undefined,
): Record<string, McpServerConfig> {
  if (!broker) return servers;
  const nodeRepl = servers[NODE_REPL_MCP_SERVER_NAME];
  if (!nodeRepl || nodeRepl.type !== "stdio") return servers;
  return {
    ...servers,
    [NODE_REPL_MCP_SERVER_NAME]: {
      ...nodeRepl,
      env: {
        ...nodeRepl.env,
        [NODE_REPL_BROWSER_BROKER_SOCKET_ENV]: broker.socketPath,
        [NODE_REPL_BROWSER_BROKER_TOKEN_ENV]: broker.token,
      },
    },
  };
}

function createSocketPath(platform: NodeJS.Platform | string): string {
  const filename = `znr-${randomUUID().replaceAll("-", "").slice(0, 12)}.sock`;
  const candidate = join(tmpdir(), filename);
  // macOS sockaddr_un.sun_path is capped at 104 bytes (103 + NUL); Linux is 108.
  // Long TMPDIR values (sandboxed apps, CI, custom temp dirs) otherwise fail listen() with EINVAL.
  if (platform !== "win32" && Buffer.byteLength(candidate) > 96) {
    return join("/tmp", filename);
  }
  return candidate;
}

async function handleSocket(
  socket: Socket,
  input: {
    browserControlPort: BrowserControlPort;
    browserSiteActivity: BrowserSiteActivity;
    logger: Logger;
    token: string;
  },
): Promise<void> {
  const abortController = new AbortController();
  let completed = false;
  let requestId = randomUUID();
  // steer will give node_repl client abort immediately after socket.destroy(), while broker At this moment, it is usually
  // Write back the picture base64. socket only when readLine During the period error and listening ( resolve At the time being cleanup It is not enough,
  // The writing response phase is completely without the listener, the end of the interruption is produced EPIPE It is not received by anyone 'error' The incident, directly hit the whole
  // Agent The process ( Unhandled error event -> exit 1). Let the guard cover socket The whole life cycle and the opposite end
  // Closing the crossing to “annule the current request” and no longer to be blown into process level errors.
  socket.on("error", (error) => {
    if (!completed) abortController.abort();
    input.logger.debug("Node REPL browser broker connection dropped", {
      event: "node_repl.browser_broker.connection.dropped",
      error: error.message,
    });
  });
  socket.once("close", () => {
    if (!completed) abortController.abort();
  });
  try {
    const raw = await readLine(socket, abortController.signal);
    const payload = JSON.parse(raw) as unknown;
    // Strictly schema will be timeout Unknown fields are straight away; the past is only complete parse Covered after success
    // randomly occupied id, The result of real parameter errors client of response id mismatch Two times mistake was taken.
    requestId = requestIdFromPayload(payload) ?? requestId;
    const request = nodeReplBrowserBrokerRequestSchema.parse(payload);
    requestId = request.id as ReturnType<typeof randomUUID>;
    const owner = authorizeRequest(request, input);
    const response = await executeRequest(
      request,
      input.browserControlPort,
      abortController.signal,
      input.browserSiteActivity,
      owner,
    );
    completed = true;
    respond(socket, response);
  } catch (error) {
    completed = true;
    respond(socket, {
      id: requestId,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

function requestIdFromPayload(payload: unknown): ReturnType<typeof randomUUID> | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const id = (payload as { id?: unknown }).id;
  return typeof id === "string" && UUID_PATTERN.test(id)
    ? (id as ReturnType<typeof randomUUID>)
    : undefined;
}

function respond(socket: Socket, response: NodeReplBrowserBrokerResponse): void {
  // The end may have already been steer Canceled after destroyed socket; There is no meaning to write, and it will only change one EPIPE.
  if (!socket.writable) return;
  socket.end(`${JSON.stringify(response)}\n`);
}

/** The browser session a request acts in: its own task, or the parent task of a browser subagent. */
export interface BrowserRequestOwner {
  sessionId: string;
  turnId?: string;
}

function authorizeRequest(
  request: NodeReplBrowserBrokerRequest,
  input: { token: string; browserSiteActivity: BrowserSiteActivity; logger: Logger },
): BrowserRequestOwner {
  const actual = Buffer.from(request.token);
  const expected = Buffer.from(input.token);
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    throw new Error("Node REPL browser broker request is not authorized");
  }
  // Shared MCP The child process can no longer bind one session, but top-level MCP metadata and cannot
  // Directly obtained Browser Authority – Private property socket token First proof of the request from the host node_repl; sessionId
  // Then by BrowserControlPort of requireSession to exercise authority, subagent Rejected directly before arrival.
  const owner = resolveBrowserRequestOwner(request, input.browserSiteActivity);
  if (process.env.ORVLET_BROWSER_SCOPE_DIAGNOSTICS === "1") {
    input.logger.debug("Browser subagent owner scope resolved", {
      event: "browser.scope_diagnostic.delegated_owner",
      runtimeScope: request.runtimeScope ?? "task",
      operation: request.op,
      requestSession: browserScopeFingerprint(request.sessionId),
      ownerSession: browserScopeFingerprint(owner.sessionId),
      requestTurn: browserScopeFingerprint(request.turnId),
      ownerTurn: browserScopeFingerprint(owner.turnId),
      sessionMapped: request.sessionId !== owner.sessionId,
      turnMapped: request.turnId !== owner.turnId,
    });
  }
  return owner;
}

/**
 * A subagent request is accepted only for a child the runtime delegated the browser to (its
 * profile names the browser tool); it then acts in the parent task's session and turn
 * (specs/browser-use.md, "Browser subagent and /browser"). Any other subagent is refused.
 */
export function resolveBrowserRequestOwner(
  request: Pick<NodeReplBrowserBrokerRequest, "runtimeScope" | "sessionId" | "turnId">,
  activity: BrowserSiteActivity,
): BrowserRequestOwner {
  if (request.runtimeScope === "subagent") {
    const delegation = activity.browserDelegation(request.sessionId);
    if (!delegation) throw new Error("Browser is not available in subagent");
    return {
      sessionId: delegation.ownerSessionId,
      ...(delegation.ownerTurnId ? { turnId: delegation.ownerTurnId } : {}),
    };
  }
  return { sessionId: request.sessionId, ...(request.turnId ? { turnId: request.turnId } : {}) };
}

/** Methods by which the agent itself moves a tab to another page. */
const AGENT_NAVIGATION_METHODS = new Set(["navigate", "back", "forward"]);

function resultPageUrl(result: unknown): string | undefined {
  if (!result || typeof result !== "object") return undefined;
  const record = result as { meta?: { currentUrl?: unknown }; state?: { url?: unknown }; tab?: { url?: unknown } };
  const url = record.meta?.currentUrl ?? record.state?.url ?? record.tab?.url;
  return typeof url === "string" && url.length > 0 ? url : undefined;
}

function resultTabId(result: unknown, command: { tabId?: string }): string | undefined {
  if (result && typeof result === "object") {
    const record = result as { meta?: { tabId?: unknown }; tab?: { tabId?: unknown } };
    const tabId = record.meta?.tabId ?? record.tab?.tabId;
    if (typeof tabId === "string" && tabId.length > 0) return tabId;
  }
  return command.tabId;
}

let reviewerSettingsReader: ApprovalReviewerSettingsReader | undefined;

/** The approval reviewer's mode (Settings → Models → Approval reviewer), read for every step. */
async function defaultReviewerMode(): Promise<string> {
  reviewerSettingsReader ??= new ApprovalReviewerSettingsReader();
  const loaded = await reviewerSettingsReader.read();
  return loaded.error ? "off" : loaded.settings.mode;
}

export async function executeRequest(
  request: NodeReplBrowserBrokerRequest,
  port: BrowserControlPort,
  signal: AbortSignal,
  activity: BrowserSiteActivity = getBrowserSiteActivity(),
  owner: BrowserRequestOwner = { sessionId: request.sessionId, ...(request.turnId ? { turnId: request.turnId } : {}) },
  loadPolicy: (projectFolder: string | undefined) => Promise<WebDomainPolicy> = (projectFolder) =>
    loadWebDomainPolicy(projectFolder ? { projectFolder } : {}),
  loadAgentPermissions: () => ReturnType<typeof loadBrowserAgentPermissions> = () => loadBrowserAgentPermissions(),
  reviewerMode: () => Promise<string> = defaultReviewerMode,
): Promise<NodeReplBrowserBrokerResponse> {
  const traceContext = request.trace as TraceContext | undefined;
  if (request.op === "list") {
    const browsers = await port.list({
      sessionId: owner.sessionId,
      turnId: owner.turnId,
      traceContext,
      signal,
    });
    return { id: request.id, ok: true, browsers };
  }
  const execute = (command: typeof request.command, accountActionApproval?: { challengeId: string }) =>
    port.execute({
      browserId: request.browserId,
      browserGeneration: request.browserGeneration,
      // A browser subagent acts in its parent task's session and turn.
      sessionId: owner.sessionId,
      turnId: owner.turnId,
      command,
      ...(accountActionApproval ? { accountActionApproval } : {}),
      traceContext,
      signal,
    });
  // The user's web domain policy (specs/web-domain-policy.md): a navigation to a refused host never
  // reaches the browser.
  const domainPolicy = await loadPolicy(activity.projectFolder(owner.sessionId) ?? activity.projectFolder(request.sessionId));
  if (request.command.method === "navigate") {
    const decision = evaluateWebDomainPolicy(domainPolicy, request.command.url);
    if (!decision.allowed) throw new Error(decision.message);
  }
  // The user's Browse, Download and Upload permissions (Settings > Browser, row 1806).
  await enforceBrowserAgentPermission({
    command: request.command as { method: string; tabId?: string; [key: string]: unknown },
    sessionId: request.sessionId,
    ownerSessionId: owner.sessionId,
    activity,
    signal,
    load: loadAgentPermissions,
  });
  // Clicks and typing on an external page are re-checked by the safety reviewer (row 1771).
  await reviewExternalWriteStep({
    command: request.command as { method: string; tabId?: string; [key: string]: unknown },
    sessionId: request.sessionId,
    ownerSessionId: owner.sessionId,
    activity,
    signal,
    reviewerMode,
  });
  // Runtime side of a per-site approval (specs/browser-use.md): while the task's current js call
  // was allowed by a site grant, only browser steps on that origin run.
  const grant = activity.activeGrant(request.sessionId);
  if (grant) {
    const check = checkBrowserCommandUnderSiteGrant(request.command, grant);
    if (check.verdict === "reject") throw new Error(check.message);
    if (check.verdict === "verify") {
      const tabId = "tabId" in request.command ? request.command.tabId : undefined;
      const stateCommand = { method: "getState" as const, ...(tabId ? { tabId } : {}) };
      const state = await execute(stateCommand);
      const origin = activity.recordCommandResult(owner.sessionId, stateCommand, state);
      if (origin !== grant.origin) {
        activity.markLeft(request.sessionId, origin ?? "an unknown page");
        throw new Error(browserSiteLeftMessage(grant.origin));
      }
    }
  }
  const result = await executeWithAccountActionApproval(
    { sessionId: request.sessionId, command: request.command },
    activity,
    signal,
    execute,
  );
  // A page that ended up on a refused host (a redirect, a link) is not returned; a tab the agent
  // itself moved there is sent to about:blank.
  if (isWebDomainPolicyActive(domainPolicy)) {
    const pageUrl = resultPageUrl(result);
    const decision = pageUrl ? evaluateWebDomainPolicy(domainPolicy, pageUrl) : ({ allowed: true } as const);
    if (!decision.allowed) {
      if (AGENT_NAVIGATION_METHODS.has(request.command.method)) {
        const tabId = resultTabId(result, "tabId" in request.command ? request.command : {});
        await execute({ method: "navigate", url: "about:blank", ...(tabId ? { tabId } : {}) }).catch(() => undefined);
      }
      throw new Error(decision.message);
    }
  }
  // Tab origins belong to the task whose tabs these are; the site-grant marker to the caller.
  const resultOrigin = activity.recordCommandResult(owner.sessionId, request.command, result);
  // about:blank and other opaque pages are not a departure; page commands on them are refused by
  // the getState check above.
  if (grant && resultOrigin && resultOrigin !== "null" && resultOrigin !== grant.origin) {
    activity.markLeft(request.sessionId, resultOrigin);
  }
  return { id: request.id, ok: true, result };
}

async function readLine(socket: Socket, signal: AbortSignal): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    let buffer = "";
    const cleanup = () => {
      socket.off("data", onData);
      socket.off("error", onError);
      signal.removeEventListener("abort", onAbort);
    };
    const onData = (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      if (Buffer.byteLength(buffer) > MAX_REQUEST_BYTES) {
        cleanup();
        reject(new Error("Node REPL browser broker request exceeded 1 MiB"));
        return;
      }
      const newline = buffer.indexOf("\n");
      if (newline < 0) return;
      cleanup();
      resolve(buffer.slice(0, newline));
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    const onAbort = () => {
      cleanup();
      reject(new DOMException("aborted", "AbortError"));
    };
    socket.on("data", onData);
    socket.once("error", onError);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function closeServer(server: Server): Promise<void> {
  if (!server.listening) return;
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}
