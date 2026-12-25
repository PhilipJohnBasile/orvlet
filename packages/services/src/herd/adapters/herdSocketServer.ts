import { createHerdEventJournal } from "./herdEventJournal.js";
// The Herd socket API (specs/herd.md, "Socket API"): Orvlet's own terminal panes over a local Unix
// socket, in herdr's request and result shapes so herdr-style scripts and agents can list, read,
// prompt, wait for and report on panes. The socket lives in a private folder (0700) with a token file
// (0600); every connection must start with `hello { token }`. Off unless the user turns it on.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmod, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { stripTerminalControls } from "@orvlet/shared/herd-socket";
import { HERDR_MAX_SEND_TEXT, HERDR_PANE_READ_MAX_LINES, herdrReportStateSchema } from "@orvlet/shared/herdr-protocol";
import type { OrvletPaneView } from "../app/paneStatusTracker.js";
import type { HerdIdMap } from "../domain/herdIds.js";
import { herdrCompatibleStatus, type HerdAgentStatus } from "../domain/herdView.js";
import type { HerdSocketBackend } from "../app/ports.js";
import { createHerdrReportServer } from "./herdrReportServer.js";
import { createHerdSocketSubscriptions, HERD_MAX_WAIT_MS, type HerdSocketSubscriptions } from "./herdSocketSubscriptions.js";
import { serveHibernation } from "./herdSocketLifecycle.js";

export type { HerdSocketBackend } from "../app/ports.js";

export interface HerdSocketServer {
  socketPath: string;
  tokenPath: string;
  /** The report-only herdr-compatible socket, when it was asked for (specs/herd.md). */
  herdrSocketPath?: string;
  close(): Promise<void>;
}

/** Report text without controls, cut on code points so no lone surrogate can remain (specs/herd.md). */
function cleanReportText(text: string, max: number): string {
  return Array.from(stripTerminalControls(text).trim()).slice(0, max).join("");
}

const MAX_LINE_BYTES = 1024 * 1024;
const MAX_CONNECTIONS = 16;
const MAX_SUBSCRIBERS = 4;
const HANDSHAKE_TIMEOUT_MS = 1_000;
/** Connections still waiting for their `hello`; the rest of the 16 stay for token holders. */
const MAX_PENDING_HANDSHAKES = 8;
/** An answered-and-ended connection is destroyed after this, even if the peer never closes. */
const CLOSE_AFTER_END_MS = 500;

type Request = { id: string; method: string; params: Record<string, unknown> };

function paneInfo(pane: OrvletPaneView, ids: HerdIdMap) {
  const workspaceId = ids.workspaceId(pane.workspaceKey);
  return {
    pane_id: ids.paneId(pane.workspaceKey, pane.terminalId),
    terminal_id: pane.terminalId,
    workspace_id: workspaceId,
    tab_id: `${workspaceId}:t1`,
    focused: false,
    cwd: pane.cwd,
    ...(pane.agent ? { agent: pane.agent, display_agent: pane.agent } : {}),
    ...(pane.title ? { title: pane.title } : {}),
    agent_status: herdrCompatibleStatus(pane.status),
  };
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Sockets and tokens of Hosts that ended without closing them (a crash or a kill). */
async function removeStaleSockets(folder: string): Promise<void> {
  for (const entry of await readdir(folder).catch(() => [] as string[])) {
    const pid = /^herdr?-(\d+)\.(?:sock|token)$/u.exec(entry)?.[1];
    if (pid && Number(pid) !== process.pid && !processAlive(Number(pid))) await rm(join(folder, entry), { force: true });
  }
}

export async function startHerdSocketServer(input: {
  folder: string;
  backend: HerdSocketBackend;
  /** Name of this Host's socket and token, unique per Host process. */
  name?: string;
  /**
   * Also serve the report-only herdr-compatible socket `herdr-<pid>.sock` (no token, like herdr's own
   * socket): `ping`, `pane.report_agent` and `pane.release_agent` only (specs/herd.md).
   */
  herdrReports?: boolean;
  /** Name of the herdr-compatible socket; defaults to `herdr-<pid>`. */
  herdrName?: string;
}): Promise<HerdSocketServer> {
  const name = input.name ?? `herd-${process.pid}`;
  await mkdir(input.folder, { recursive: true, mode: 0o700 });
  await chmod(input.folder, 0o700);
  await removeStaleSockets(input.folder);
  const socketPath = join(input.folder, `${name}.sock`);
  const tokenPath = join(input.folder, `${name}.token`);
  await rm(socketPath, { force: true });
  const token = randomBytes(32).toString("hex");
  await writeFile(tokenPath, `${token}\n`, { mode: 0o600 });
  const ids = input.backend.ids;
  const connections = new Set<Socket>();
  let subscribers = 0;
  const eventOwner = await createHerdEventJournal(input.backend).catch(async (error: unknown) => {
    await rm(tokenPath, { force: true });
    throw error;
  });
  const subscriptionBackend: HerdSocketBackend = {
    ids, eventJournal: eventOwner.journal,
    panes: async () => { const panes = await input.backend.panes(); eventOwner.sync(panes); return panes; },
    read: input.backend.read.bind(input.backend), send: input.backend.send.bind(input.backend),
    report: input.backend.report.bind(input.backend), release: input.backend.release.bind(input.backend),
    watch: input.backend.watch.bind(input.backend),
  };

  const tokenMatches = (value: unknown) => {
    if (typeof value !== "string" || value.length !== token.length) return false;
    return timingSafeEqual(Buffer.from(value), Buffer.from(token));
  };

  const findPane = async (paneId: unknown) => {
    const terminalId = ids.terminalId(paneId);
    // The whole id must match, so `w2:p1` does not reach pane 1 of workspace w1.
    const pane = terminalId
      ? (await input.backend.panes()).find(
          (entry) => entry.terminalId === terminalId && ids.paneId(entry.workspaceKey, entry.terminalId) === paneId,
        )
      : undefined;
    if (!pane) throw Object.assign(new Error("pane not found"), { code: "not_found" });
    return pane;
  };

  /** `herdr` marks a herdr-compatible report: herdr also accepts `done`, which Orvlet latches from idle. */
  const reportAgent = async (params: Record<string, unknown>, herdr = false) => {
    const pane = await findPane(params.pane_id);
    const state = herdrReportStateSchema.safeParse(herdr && params.state === "done" ? "idle" : params.state);
    const source = typeof params.source === "string" ? cleanReportText(params.source, 100) : "";
    // Stored without control characters or escape sequences (specs/herd.md).
    const agent = typeof params.agent === "string" ? cleanReportText(params.agent, 100) : "";
    if (!state.success || !source || !agent) throw Object.assign(new Error("invalid report"), { code: "invalid_params" });
    const message = typeof params.message === "string" ? cleanReportText(params.message, 200) : undefined;
    input.backend.report(pane.terminalId, { source, agent, state: state.data, ...(message ? { message } : {}), at: Date.now() });
    return { type: "ok" };
  };
  const releaseAgent = async (params: Record<string, unknown>) => {
    const pane = await findPane(params.pane_id);
    if (typeof params.source === "string") input.backend.release(pane.terminalId, cleanReportText(params.source, 100));
    return { type: "ok" };
  };

  const handle = async (
    request: Request,
    subscriptions: HerdSocketSubscriptions,
    setAfterAcknowledgement: (callback: () => void) => void,
  ) => {
    const { method, params } = request;
    switch (method) {
      case "ping":
        return { type: "pong", version: "orvlet-herd", protocol: 1 };
      case "workspace.list": {
        const panes = await input.backend.panes();
        const keys = [...new Set(panes.map((pane) => pane.workspaceKey))];
        return {
          type: "workspace_list",
          workspaces: keys.map((key, index) => ({
            workspace_id: ids.workspaceId(key),
            number: index + 1,
            label: key.split("/").filter(Boolean).pop() ?? key,
            focused: false,
            pane_count: panes.filter((pane) => pane.workspaceKey === key).length,
          })),
        };
      }
      case "pane.list":
        return { type: "pane_list", panes: (await input.backend.panes()).map((pane) => paneInfo(pane, ids)) };
      case "agent.list":
        return {
          type: "agent_list",
          agents: (await input.backend.panes()).filter((pane) => pane.agent).map((pane) => paneInfo(pane, ids)),
        };
      case "api.snapshot": {
        const panes = await input.backend.panes();
        eventOwner.sync(panes);
        return { type: "session_snapshot", snapshot: { panes: panes.map((pane) => paneInfo(pane, ids)) }, cursor: eventOwner.journal.cursor() };
      }
      case "pane.read": {
        const pane = await findPane(params.pane_id);
        const lines = Math.max(1, Math.min(HERDR_PANE_READ_MAX_LINES, Number(params.lines) || 100));
        const text = await input.backend.read(pane.terminalId, lines);
        return { type: "pane_read", read: { pane_id: ids.paneId(pane.workspaceKey, pane.terminalId), source: "recent", format: "plain", text, truncated: false } };
      }
      case "pane.send_text":
      case "agent.prompt": {
        const pane = await findPane(method === "agent.prompt" ? params.target : params.pane_id);
        const text = typeof params.text === "string" ? params.text : "";
        if (!text || text.length > HERDR_MAX_SEND_TEXT) throw Object.assign(new Error("text is empty or too long"), { code: "invalid_params" });
        await input.backend.send(pane.terminalId, method === "agent.prompt" ? `${text.replace(/\n+$/u, "")}\n` : text);
        return method === "agent.prompt" ? { type: "agent_prompted", agent: paneInfo(pane, ids) } : { type: "ok" };
      }
      case "pane.report_agent":
        return reportAgent(params);
      case "pane.release_agent":
        return releaseAgent(params);
      case "pane.hibernated":
      case "pane.hibernate":
      case "pane.wake":
        return await serveHibernation({
          method, params, backend: input.backend, ids, findPane, paneInfo: (pane) => paneInfo(pane, ids),
        });
      case "agent.wait": {
        const timeoutMs = Math.max(1, Math.min(HERD_MAX_WAIT_MS, Number(params.timeout_ms) || HERD_MAX_WAIT_MS));
        const matched = await subscriptions.wait(params.target, params.until, timeoutMs);
        if (!matched) throw Object.assign(new Error("the wait ended without a match"), { code: "timeout" });
        return {
          type: "wait_matched",
          event: {
            event: "pane_agent_status_changed",
            data: {
              pane_id: ids.paneId(matched.pane.workspaceKey, matched.pane.terminalId),
              agent_status: herdrCompatibleStatus(matched.status as HerdAgentStatus),
            },
          },
        };
      }
      case "events.subscribe": {
        await subscriptions.subscribe(params, request.id, setAfterAcknowledgement);
        return { type: "subscription_started", stream_id: eventOwner.journal.streamId };
      }
      default:
        throw Object.assign(new Error(`unknown method ${method}`), { code: "unknown_method" });
    }
  };

  const pendingHandshakes = new Set<Socket>();
  const server: Server = createServer((socket) => {
    // A new connection evicts the oldest one still waiting for its hello, so clients without the
    // token cannot keep a token holder (who sends hello at once) out.
    const evictOldestPending = () => {
      const oldest = pendingHandshakes.values().next().value;
      if (!oldest) return false;
      pendingHandshakes.delete(oldest);
      connections.delete(oldest);
      oldest.destroy();
      return true;
    };
    if (pendingHandshakes.size >= MAX_PENDING_HANDSHAKES) evictOldestPending();
    if (connections.size >= MAX_CONNECTIONS && !evictOldestPending()) {
      socket.destroy();
      return;
    }
    connections.add(socket);
    pendingHandshakes.add(socket);
    let authenticated = false;
    let refused = false;
    // A connection that does not authenticate soon gives its slot back.
    const handshake = setTimeout(() => {
      if (!authenticated) socket.destroy();
    }, HANDSHAKE_TIMEOUT_MS);
    handshake.unref?.();
    let buffer = "";
    let closed = false;
    const afterResponse = new WeakMap<Request, () => void>();
    const write = (value: unknown) => {
      if (!socket.destroyed && !socket.writableEnded) socket.write(`${JSON.stringify(value)}\n`);
    };
    const subscriptions = createHerdSocketSubscriptions({
      socket,
      backend: subscriptionBackend,
      ids,
      write,
      reserveSubscriber: () => {
        if (subscribers >= MAX_SUBSCRIBERS) throw Object.assign(new Error("too many subscriptions"), { code: "busy" });
        subscribers += 1;
        let slotHeld = true;
        return () => {
          if (!slotHeld) return;
          slotHeld = false;
          subscribers -= 1;
        };
      },
    });
    socket.on("data", (chunk) => {
      if (refused) return;
      buffer += chunk.toString("utf8");
      if (buffer.length > MAX_LINE_BYTES) {
        socket.destroy();
        return;
      }
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf("\n");
        if (!line) continue;
        let request: Request;
        try {
          const parsed = JSON.parse(line) as Partial<Request>;
          if (typeof parsed.id !== "string" || typeof parsed.method !== "string") throw new Error("bad request");
          request = { id: parsed.id.slice(0, 200), method: parsed.method, params: (parsed.params as Record<string, unknown>) ?? {} };
        } catch {
          socket.destroy();
          return;
        }
        if (!authenticated) {
          if (request.method === "hello" && tokenMatches(request.params.token)) {
            authenticated = true;
            pendingHandshakes.delete(socket);
            write({ id: request.id, result: { type: "hello", protocol: 1 } });
            clearTimeout(handshake);
          } else {
            // Refused and closed: nothing after a wrong first line is read.
            refused = true;
            buffer = "";
            socket.end(`${JSON.stringify({ id: request.id, error: { code: "unauthorized", message: "hello with the token first" } })}\n`);
            setTimeout(() => socket.destroy(), CLOSE_AFTER_END_MS).unref?.();
            return;
          }
          continue;
        }
        void handle(request, subscriptions, (callback) => afterResponse.set(request, callback)).then(
          (result) => {
            write({ id: request.id, result });
            afterResponse.get(request)?.();
          },
          (error: unknown) => {
            write({
              id: request.id,
              error: {
                code: (error as { code?: string }).code ?? "internal",
                message: error instanceof Error ? error.message : "request failed",
              },
            });
          },
        );
      }
    });
    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearTimeout(handshake);
      connections.delete(socket);
      pendingHandshakes.delete(socket);
      subscriptions.close();
    };
    socket.on("close", cleanup);
    socket.on("error", cleanup);
  });
  // The herdr-compatible socket has no token, like herdr's own: the private folder and the socket's
  // 0600 mode are the boundary, and it only accepts reports, so it can never type into a terminal.
  const herdrSocketPath = input.herdrReports ? join(input.folder, `${input.herdrName ?? `herdr-${process.pid}`}.sock`) : null;
  // Its own connection set and cap: report connections never count against the token socket.
  const herdrConnections = new Set<Socket>();
  const herdrServer: Server | null = herdrSocketPath
    ? createHerdrReportServer({ connections: herdrConnections, report: (params) => reportAgent(params, true), release: releaseAgent })
    : null;
  const closeServers = async () => {
    for (const socket of connections) socket.destroy();
    for (const socket of herdrConnections) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (herdrServer?.listening) await new Promise<void>((resolve) => herdrServer.close(() => resolve()));
    await rm(socketPath, { force: true });
    if (herdrSocketPath) await rm(herdrSocketPath, { force: true });
    await rm(tokenPath, { force: true });
  };
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, () => resolve());
    });
    await chmod(socketPath, 0o600);
    if (herdrServer && herdrSocketPath) {
      await rm(herdrSocketPath, { force: true });
      await new Promise<void>((resolve, reject) => {
        herdrServer.once("error", reject);
        herdrServer.listen(herdrSocketPath, () => resolve());
      });
      await chmod(herdrSocketPath, 0o600);
    }
  } catch (error) {
    eventOwner.close();
    await closeServers();
    throw error;
  }
  return {
    socketPath,
    tokenPath,
    ...(herdrSocketPath ? { herdrSocketPath } : {}),
    async close() {
      eventOwner.close();
      await closeServers();
    },
  };
}
