// A fake herdr server for tests (specs/herdr-integration.md): newline-delimited JSON over a Unix
// socket in a private temporary folder, answering with herdr's result shapes, closing each
// connection after one answer (as herdr does) except subscriptions, pushing subscription events and
// able to force `events_lost`.
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface FakeHerdrState {
  workspaces: Array<Record<string, unknown>>;
  tabs: Array<Record<string, unknown>>;
  panes: Array<Record<string, unknown>>;
  agents: Array<Record<string, unknown>>;
}

export interface FakeHerdr {
  socketPath: string;
  folder: string;
  state: FakeHerdrState;
  requests: Array<{ method: string; params: Record<string, unknown> }>;
  /** Pushes one `{ event, data }` line to every subscription connection. */
  push(event: string, data: Record<string, unknown>): void;
  /** Sends `events_lost` on every subscription and closes it, like herdr when a subscriber lags. */
  loseEvents(): void;
  subscriptionCount(): number;
  close(): Promise<void>;
}

export function defaultFakeHerdrState(): FakeHerdrState {
  return {
    workspaces: [{ workspace_id: "w1", number: 1, label: "api", focused: true, pane_count: 2, tab_count: 1, active_tab_id: "w1:t1", agent_status: "working" }],
    tabs: [{ tab_id: "w1:t1", workspace_id: "w1", number: 1, label: "agents", focused: true, pane_count: 2, agent_status: "working" }],
    panes: [
      { pane_id: "w1:p1", terminal_id: "t1", workspace_id: "w1", tab_id: "w1:t1", focused: true, agent: "claude", display_agent: "Claude Code", agent_status: "working" },
      { pane_id: "w1:p2", terminal_id: "t2", workspace_id: "w1", tab_id: "w1:t1", focused: false, agent_status: "unknown" },
    ],
    agents: [
      { terminal_id: "t1", agent: "claude", display_agent: "Claude Code", agent_status: "working", workspace_id: "w1", tab_id: "w1:t1", pane_id: "w1:p1", focused: true, future_field: { kept: true } },
    ],
  };
}

export async function startFakeHerdr(state: FakeHerdrState = defaultFakeHerdrState()): Promise<FakeHerdr> {
  const folder = await realpath(await mkdtemp(join(tmpdir(), "orvlet-fake-herdr-")));
  const socketPath = join(folder, "herdr.sock");
  const requests: FakeHerdr["requests"] = [];
  const subscriptions = new Map<Socket, string>();
  const connections = new Set<Socket>();
  const reply = (socket: Socket, id: string, result: Record<string, unknown>) =>
    socket.write(`${JSON.stringify({ id, result })}\n`);
  const fail = (socket: Socket, id: string, code: string, message: string) =>
    socket.write(`${JSON.stringify({ id, error: { code, message } })}\n`);
  const server: Server = createServer((socket) => {
    connections.add(socket);
    socket.on("close", () => connections.delete(socket));
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf("\n");
        const { id, method, params = {} } = JSON.parse(line) as { id: string; method: string; params?: Record<string, unknown> };
        requests.push({ method, params });
        switch (method) {
          case "ping": reply(socket, id, { type: "pong", version: "0.0.0-test", protocol: 1 }); break;
          case "workspace.list": reply(socket, id, { type: "workspace_list", workspaces: state.workspaces }); break;
          case "tab.list": reply(socket, id, { type: "tab_list", tabs: state.tabs }); break;
          case "pane.list": reply(socket, id, { type: "pane_list", panes: state.panes }); break;
          case "agent.list": reply(socket, id, { type: "agent_list", agents: state.agents }); break;
          case "pane.read":
            if (!state.panes.some((pane) => pane.pane_id === params.pane_id)) { fail(socket, id, "not_found", "pane not found"); break; }
            reply(socket, id, { type: "pane_read", read: { pane_id: params.pane_id, workspace_id: "w1", tab_id: "w1:t1", source: "recent", format: "plain", text: "line one\nline two", revision: 3, truncated: false } });
            break;
          case "pane.send_text": case "pane.report_agent": reply(socket, id, { type: "ok" }); break;
          case "pane.focus": reply(socket, id, { type: "pane_info", pane: state.panes[0] }); break;
          case "agent.prompt": reply(socket, id, { type: "agent_prompted", agent: state.agents[0] }); break;
          case "agent.wait": reply(socket, id, { type: "wait_matched", event: { event: "pane_agent_status_changed", data: { pane_id: params.target, agent_status: "done" } } }); break;
          case "events.subscribe": subscriptions.set(socket, id); reply(socket, id, { type: "subscription_started" }); break;
          default: fail(socket, id, "unknown_method", `unknown method ${method}`);
        }
        // Like herdr, one request per connection; only a subscription stays open.
        if (method !== "events.subscribe") {
          socket.end();
          return;
        }
      }
    });
    socket.on("close", () => subscriptions.delete(socket));
    socket.on("error", () => subscriptions.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  return {
    socketPath,
    folder,
    state,
    requests,
    push(event, data) {
      for (const socket of subscriptions.keys()) socket.write(`${JSON.stringify({ event, data })}\n`);
    },
    loseEvents() {
      for (const [socket, id] of subscriptions) {
        socket.end(`${JSON.stringify({ id, error: { code: "events_lost", message: "subscriber fell behind" } })}\n`);
      }
      subscriptions.clear();
    },
    subscriptionCount: () => subscriptions.size,
    async close() {
      for (const socket of connections) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(folder, { recursive: true, force: true });
    },
  };
}
