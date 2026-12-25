// `orvlet api <method> [<json params>] [--socket <path>]` (specs/headless-server.md): one JSON-RPC
// call to a running `orvlet serve` over its Unix socket, with ORVLET_SERVE_TOKEN or the owner token.
// `runs.subscribe` prints one event per line until the run closes or fails.
import { readFile } from "node:fs/promises";
import { connect, type Socket } from "node:net";
import { join } from "node:path";
import { serveStateDir } from "./config-files.js";

export interface ApiCommandContext {
  argv: readonly string[];
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  env: NodeJS.ProcessEnv;
}

export const API_USAGE = `Usage: orvlet api <method> [<json params>] [--socket <path>]

Calls a running \`orvlet serve\` over its Unix socket. Methods: agents.list, runs.start, runs.list,
runs.get, runs.events, runs.send, runs.approve, runs.cancel, runs.close, runs.grant,
runs.subscribe, sidecars.list, sidecars.logs, sidecars.restart. The token is ORVLET_SERVE_TOKEN
(set for sidecars) or the owner token. Changing a run needs its grant in the params ("grant").
`;

export async function resolveServeToken(env: NodeJS.ProcessEnv): Promise<string> {
  const fromEnv = env.ORVLET_SERVE_TOKEN?.trim();
  if (fromEnv) return fromEnv;
  const text = await readFile(join(serveStateDir(env), "owner.token"), "utf8").catch(() => "");
  if (!text.trim()) throw new Error("No token: set ORVLET_SERVE_TOKEN or start `orvlet serve` once to create the owner token.");
  return text.trim();
}

export async function resolveServeSocket(env: NodeJS.ProcessEnv): Promise<string> {
  const fromEnv = env.ORVLET_SERVE_SOCKET?.trim();
  if (fromEnv) return fromEnv;
  const text = await readFile(join(serveStateDir(env), "server.json"), "utf8").catch(() => "");
  const socket = text ? (JSON.parse(text) as { socket?: string | null }).socket : undefined;
  if (!socket) throw new Error("No running `orvlet serve` with a socket was found.");
  return socket;
}

/** A newline JSON-RPC connection to the server's socket. */
export class ServeSocketClient {
  private buffer = "";
  private nextId = 1;
  private readonly waiting = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  onNotification: (method: string, params: unknown) => void = () => undefined;
  readonly closed: Promise<void>;

  private constructor(private readonly socket: Socket) {
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => this.receive(chunk));
    this.closed = new Promise((resolve) => socket.once("close", () => {
      for (const waiter of this.waiting.values()) waiter.reject(new Error("The server closed the connection."));
      this.waiting.clear();
      resolve();
    }));
  }

  static connect(path: string): Promise<ServeSocketClient> {
    return new Promise((resolve, reject) => {
      const socket = connect(path);
      socket.once("error", reject);
      socket.once("connect", () => {
        socket.off("error", reject);
        socket.on("error", () => undefined);
        resolve(new ServeSocketClient(socket));
      });
    });
  }

  call(method: string, params: unknown): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.waiting.set(id, { resolve, reject });
      this.socket.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  close(): void {
    this.socket.end();
  }

  private receive(chunk: string): void {
    this.buffer += chunk;
    let index: number;
    while ((index = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, index);
      this.buffer = this.buffer.slice(index + 1);
      if (!line.trim()) continue;
      const message = JSON.parse(line) as { id?: number; method?: string; params?: unknown; result?: unknown; error?: { message: string } };
      if (message.method) {
        this.onNotification(message.method, message.params);
        continue;
      }
      const waiter = message.id === undefined ? undefined : this.waiting.get(message.id);
      if (!waiter) continue;
      this.waiting.delete(message.id!);
      if (message.error) waiter.reject(new Error(message.error.message));
      else waiter.resolve(message.result);
    }
  }
}

export async function runApiCommand(context: ApiCommandContext): Promise<number> {
  const args = [...context.argv];
  let socketPath: string | undefined;
  const socketIndex = args.indexOf("--socket");
  if (socketIndex >= 0) {
    socketPath = args[socketIndex + 1];
    args.splice(socketIndex, 2);
  }
  const [method, paramsText] = args;
  if (!method || method === "--help" || method === "-h") {
    context.stdout.write(API_USAGE);
    return method ? 0 : 2;
  }
  let params: unknown = {};
  if (paramsText) {
    try {
      params = JSON.parse(paramsText);
    } catch {
      context.stderr.write("The params must be a JSON object.\n");
      return 2;
    }
  }
  const client = await ServeSocketClient.connect(socketPath ?? (await resolveServeSocket(context.env)));
  try {
    await client.call("auth", { token: await resolveServeToken(context.env) });
    if (method === "runs.subscribe") {
      const runId = String((params as { runId?: unknown }).runId ?? "");
      const ended = new Promise<void>((resolve) => {
        client.onNotification = (name, value) => {
          if (name !== "run.event") return;
          const event = (value as { event: { type: string; data: { status?: string } } }).event;
          context.stdout.write(`${JSON.stringify(event)}\n`);
          if (event.type === "status" && (event.data.status === "closed" || event.data.status === "failed")) resolve();
        };
      });
      await client.call("runs.subscribe", { runId, after: (params as { after?: number }).after ?? 0 });
      await Promise.race([ended, client.closed]);
      return 0;
    }
    context.stdout.write(`${JSON.stringify(await client.call(method, params), null, 2)}\n`);
    return 0;
  } catch (error) {
    context.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  } finally {
    client.close();
  }
}
