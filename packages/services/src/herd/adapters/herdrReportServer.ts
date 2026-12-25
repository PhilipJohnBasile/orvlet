// The report-only herdr-compatible socket (specs/herd.md, "herdr-compatible reports"): no token, like
// herdr's own socket, one request per connection, and only ping, pane.report_agent and
// pane.release_agent. Everything else is answered `forbidden`, so it can never read or type into a pane.
import { createServer, type Server, type Socket } from "node:net";

type Request = { id: string; method: string; params: Record<string, unknown> };

/** Report connections at once; separate from the token socket's cap (specs/herd.md). */
export const HERDR_REPORT_MAX_CONNECTIONS = 4;
/** A report connection must send its full request line within this time. */
export const HERDR_REPORT_IDLE_MS = 2_000;
/** An answered connection is destroyed this long after its answer, even if the peer never closes. */
export const HERDR_REPORT_CLOSE_AFTER_END_MS = 500;
/** Token bucket for reports and releases across all report connections. */
export const HERDR_REPORT_BURST = 20;
export const HERDR_REPORT_PER_SECOND = 10;

export function createHerdrReportServer(input: {
  /** This socket's own connections. */
  connections: Set<Socket>;
  report(params: Record<string, unknown>): Promise<unknown>;
  release(params: Record<string, unknown>): Promise<unknown>;
  maxConnections?: number;
  idleMs?: number;
  maxLineBytes?: number;
  now?: () => number;
}): Server {
  const maxConnections = input.maxConnections ?? HERDR_REPORT_MAX_CONNECTIONS;
  const idleMs = input.idleMs ?? HERDR_REPORT_IDLE_MS;
  const maxLineBytes = input.maxLineBytes ?? 64 * 1024;
  const now = input.now ?? Date.now;
  let tokens = HERDR_REPORT_BURST;
  let refilledAt = now();
  const takeToken = () => {
    const at = now();
    tokens = Math.min(HERDR_REPORT_BURST, tokens + ((at - refilledAt) / 1000) * HERDR_REPORT_PER_SECOND);
    refilledAt = at;
    if (tokens < 1) return false;
    tokens -= 1;
    return true;
  };
  const refuse = (code: string, message: string) => Promise.reject(Object.assign(new Error(message), { code }));
  return createServer((socket) => {
    if (input.connections.size >= maxConnections) {
      socket.destroy();
      return;
    }
    input.connections.add(socket);
    let buffer = "";
    let answered = false;
    const idle = setTimeout(() => socket.destroy(), idleMs);
    idle.unref?.();
    const reply = (value: unknown) => {
      if (!socket.destroyed && !socket.writableEnded) socket.end(`${JSON.stringify(value)}\n`);
      // A half-open peer that never closes its side must not keep the slot (specs/herd.md).
      setTimeout(() => socket.destroy(), HERDR_REPORT_CLOSE_AFTER_END_MS).unref?.();
    };
    socket.on("data", (chunk) => {
      if (answered) return;
      buffer += chunk.toString("utf8");
      if (buffer.length > maxLineBytes) {
        socket.destroy();
        return;
      }
      const newline = buffer.indexOf("\n");
      if (newline < 0) return;
      let request: Request;
      try {
        const parsed = JSON.parse(buffer.slice(0, newline)) as Partial<Request>;
        if (typeof parsed.id !== "string" || typeof parsed.method !== "string") throw new Error("bad request");
        const params =
          parsed.params && typeof parsed.params === "object" && !Array.isArray(parsed.params)
            ? (parsed.params as Record<string, unknown>)
            : {};
        request = { id: parsed.id.slice(0, 200), method: parsed.method, params };
      } catch {
        socket.destroy();
        return;
      }
      // herdr answers one request per connection and then closes it.
      answered = true;
      buffer = "";
      clearTimeout(idle);
      const reportLike = request.method === "pane.report_agent" || request.method === "pane.release_agent";
      const result =
        request.method === "ping"
          ? Promise.resolve({ type: "pong", version: "orvlet-herd", protocol: 1 })
          : !reportLike
            ? refuse("forbidden", "this socket accepts only ping, pane.report_agent and pane.release_agent")
            : !takeToken()
              ? refuse("rate_limited", "too many reports; try again shortly")
              : request.method === "pane.report_agent"
                ? input.report(request.params)
                : input.release(request.params);
      void result.then(
        (value) => reply({ id: request.id, result: value }),
        (error: unknown) =>
          reply({
            id: request.id,
            error: {
              code: (error as { code?: string }).code ?? "internal",
              message: error instanceof Error ? error.message : "request failed",
            },
          }),
      );
    });
    const cleanup = () => {
      clearTimeout(idle);
      input.connections.delete(socket);
    };
    socket.on("close", cleanup);
    socket.on("error", cleanup);
  });
}
