// JSON-RPC 2.0 over a Unix domain socket for scripts, sidecars and subagents
// (specs/headless-server.md, "Unix-socket JSON-RPC"). One JSON object per line; `auth` first; every
// other method goes through the shared ServeApi with the connection's device.
import { createServer, type Server, type Socket } from "node:net";
import type { ServeApi } from "./api.js";
import type { Principal, ServeAuthenticator } from "./auth.js";
import { ServeApiError, toServeApiError } from "./errors.js";

const MAX_LINE_CHARS = 1024 * 1024;

type RpcId = string | number | null;

function reply(socket: Socket, id: RpcId, result: unknown): void {
  if (!socket.destroyed) socket.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
}

function fail(socket: Socket, id: RpcId, code: number, message: string, data?: unknown): void {
  if (!socket.destroyed)
    socket.write(`${JSON.stringify({ jsonrpc: "2.0", id, error: { code, message, ...(data === undefined ? {} : { data }) } })}\n`);
}

export function createServeRpcServer(input: { api: ServeApi; auth: ServeAuthenticator }): Server {
  return createServer((socket) => {
    // Failed attempts on the socket are counted together, so reconnecting does not reset the
    // lockout; a valid token always authenticates, so nobody can lock the owner out.
    const peer = "unix-socket";
    let principal: Principal | undefined;
    let buffer = "";
    const subscriptions = new Map<string, () => void>();
    let chain: Promise<void> = Promise.resolve();
    socket.setEncoding("utf8");
    socket.on("error", () => undefined);
    socket.on("close", () => {
      for (const stop of subscriptions.values()) stop();
      subscriptions.clear();
    });

    const handle = async (message: Record<string, unknown>) => {
      const id = (message.id ?? null) as RpcId;
      if (message.jsonrpc !== "2.0" || typeof message.method !== "string")
        return fail(socket, id, -32600, "Not a JSON-RPC 2.0 request.");
      const params = (message.params ?? {}) as Record<string, unknown>;
      try {
        if (message.method === "auth") {
          principal = await input.auth.authenticate(typeof params.token === "string" ? params.token : undefined, peer);
          return reply(socket, id, { deviceId: principal.deviceId, name: principal.name, role: principal.role });
        }
        if (!principal) throw new ServeApiError("unauthenticated", "Call auth with a device token first.");
        if (message.method === "runs.subscribe") {
          const runId = String(params.runId ?? "");
          const after = typeof params.after === "number" ? params.after : 0;
          // Reading the run first applies a linked user's permissions (specs/serve-access-control.md).
          await input.api.call(principal, "runs.get", { runId });
          subscriptions.get(runId)?.();
          const stop = input.api.subscribe(
            principal,
            runId,
            after,
            (event) => {
              if (!socket.destroyed) socket.write(`${JSON.stringify({ jsonrpc: "2.0", method: "run.event", params: { runId, event } })}\n`);
            },
            // Access was revoked while subscribed (specs/serve-access-control.md).
            (error) => {
              if (subscriptions.get(runId) === stop) subscriptions.delete(runId);
              if (!socket.destroyed) {
                const params = { runId, error: { code: error.code, message: error.message } };
                socket.write(`${JSON.stringify({ jsonrpc: "2.0", method: "run.unsubscribed", params })}\n`);
              }
            },
          );
          subscriptions.set(runId, stop);
          return reply(socket, id, { subscribed: true });
        }
        if (message.method === "runs.unsubscribe") {
          subscriptions.get(String(params.runId ?? ""))?.();
          subscriptions.delete(String(params.runId ?? ""));
          return reply(socket, id, { subscribed: false });
        }
        const grant = typeof params.grant === "string" ? params.grant : undefined;
        const { grant: _grant, ...rest } = params;
        const result = await input.api.call(principal, message.method, rest, grant);
        return reply(socket, id, result);
      } catch (error) {
        const failure = toServeApiError(error);
        if (failure.code === "not_found" && failure.message.startsWith("Unknown method"))
          return fail(socket, id, -32601, failure.message);
        return fail(socket, id, failure.rpcCode, failure.message, { code: failure.code });
      }
    };

    socket.on("data", (chunk: string) => {
      buffer += chunk;
      if (buffer.length > MAX_LINE_CHARS) {
        fail(socket, null, -32600, "The message is larger than 1 MiB.");
        socket.destroy();
        return;
      }
      let index: number;
      while ((index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (!line) continue;
        let message: unknown;
        try {
          message = JSON.parse(line);
        } catch {
          fail(socket, null, -32700, "Parse error.");
          continue;
        }
        if (typeof message !== "object" || message === null || Array.isArray(message)) {
          fail(socket, null, -32600, "Not a JSON-RPC 2.0 request.");
          continue;
        }
        // In order: `auth` is admitted before any later request of the connection.
        const next = message as Record<string, unknown>;
        chain = chain.then(() => handle(next));
      }
    });
  });
}
