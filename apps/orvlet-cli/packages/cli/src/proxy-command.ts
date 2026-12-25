// `orvlet proxy stdio-to-uds` and `orvlet proxy responses` (specs/internal-transport-proxies.md):
// small local relays in the manner of Codex's `stdio-to-uds` and `responses-api-proxy`. Neither
// loads the agent runtime, a provider or storage.
import { writeFile, rename } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { connect } from "node:net";
import { dirname, join } from "node:path";

const USAGE = `Usage:
  orvlet proxy stdio-to-uds <socket-path>
      Relay this process's stdin to a Unix domain socket and the socket's data to stdout.
  orvlet proxy responses --upstream-url <url> [--port <n>] [--server-info <file>] [--http-shutdown]
      Read an API key from stdin, listen on 127.0.0.1 and forward only POST /v1/responses to the
      upstream URL with "Authorization: Bearer <key>". Clients never see the key.
`;

export interface ProxyCommandContext {
  argv: readonly string[];
  stdin: NodeJS.ReadableStream;
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  /** Resolves when the command should stop (tests); the CLI stops on SIGINT/SIGTERM. */
  stopSignal?: AbortSignal;
}

export async function runProxyCommand(context: ProxyCommandContext): Promise<number> {
  const [subcommand, ...rest] = context.argv;
  if (!subcommand || subcommand === "--help" || subcommand === "-h") {
    context.stdout.write(USAGE);
    return subcommand ? 0 : 1;
  }
  if (subcommand === "stdio-to-uds") return runStdioToUds(context, rest);
  if (subcommand === "responses") return runResponsesProxy(context, rest);
  context.stderr.write(`Unknown proxy command: ${subcommand}\n${USAGE}`);
  return 1;
}

// ── stdio-to-uds ────────────────────────────────────────────────────────────────────────────────

async function runStdioToUds(context: ProxyCommandContext, argv: readonly string[]): Promise<number> {
  if (argv.length !== 1 || !argv[0] || argv[0].startsWith("-")) {
    context.stderr.write("Usage: orvlet proxy stdio-to-uds <socket-path>\n");
    return 1;
  }
  const socketPath = argv[0];
  return await new Promise<number>((resolve) => {
    const socket = connect(socketPath);
    let settled = false;
    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      context.stdin.unpipe(socket);
      socket.destroy();
      resolve(code);
    };
    socket.once("connect", () => {
      context.stdin.pipe(socket);
      socket.pipe(context.stdout as NodeJS.WritableStream, { end: false });
    });
    socket.once("error", (error: NodeJS.ErrnoException) => {
      context.stderr.write(`Could not use the socket ${socketPath}: ${error.code ?? error.message}\n`);
      finish(1);
    });
    // The peer closing the socket ends the relay; stdin ending half-closes the socket so the peer
    // can still answer.
    socket.once("close", () => finish(0));
    context.stdin.once("end", () => socket.end());
    context.stopSignal?.addEventListener("abort", () => finish(0), { once: true });
  });
}

// ── responses ───────────────────────────────────────────────────────────────────────────────────

const RESPONSES_PATH = "/v1/responses";
const MAX_KEY_BYTES = 16 * 1024;
/** Request headers that are never forwarded: the client's own credentials and hop-by-hop headers. */
const DROPPED_REQUEST_HEADERS = new Set([
  "authorization",
  "host",
  "connection",
  "keep-alive",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "content-length",
]);
const DROPPED_RESPONSE_HEADERS = new Set([
  "connection",
  "keep-alive",
  "transfer-encoding",
  "content-length",
  "content-encoding",
]);

interface ResponsesOptions {
  upstreamUrl: URL;
  port: number;
  serverInfo?: string;
  httpShutdown: boolean;
}

export function parseResponsesProxyArgs(argv: readonly string[]): ResponsesOptions | { error: string } {
  let upstream: string | undefined;
  let port = 0;
  let serverInfo: string | undefined;
  let httpShutdown = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    const equals = arg.indexOf("=");
    const flag = equals < 0 ? arg : arg.slice(0, equals);
    if (flag === "--http-shutdown" && equals < 0) {
      httpShutdown = true;
      continue;
    }
    if (flag !== "--upstream-url" && flag !== "--port" && flag !== "--server-info") {
      return { error: `Unknown option: ${arg}` };
    }
    const value = equals < 0 ? argv[++index] : arg.slice(equals + 1);
    if (!value) return { error: `${flag} requires a value.` };
    if (flag === "--upstream-url") upstream = value;
    if (flag === "--server-info") serverInfo = value;
    if (flag === "--port") {
      const parsed = Number(value);
      if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65_535) {
        return { error: "--port must be a port number (0 picks a free port)." };
      }
      port = parsed;
    }
  }
  if (!upstream) return { error: "--upstream-url is required; Orvlet has no default provider." };
  let upstreamUrl: URL;
  try {
    upstreamUrl = new URL(upstream);
  } catch {
    return { error: "--upstream-url must be an http or https URL." };
  }
  if (upstreamUrl.protocol !== "http:" && upstreamUrl.protocol !== "https:") {
    return { error: "--upstream-url must be an http or https URL." };
  }
  if (upstreamUrl.username || upstreamUrl.password) {
    return { error: "--upstream-url must not contain credentials; pass the key on stdin." };
  }
  return { upstreamUrl, port, ...(serverInfo ? { serverInfo } : {}), httpShutdown };
}

async function readKey(stdin: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stdin) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    size += buffer.length;
    if (size > MAX_KEY_BYTES) throw new Error("The API key on stdin is too long.");
    chunks.push(buffer);
  }
  const key = Buffer.concat(chunks).toString("utf8").trim();
  if (!key) throw new Error("Pass the API key on stdin (for example: printenv MY_KEY | orvlet proxy responses …).");
  if (/[\r\n\0]/u.test(key)) throw new Error("The API key on stdin must be a single line.");
  return key;
}

async function runResponsesProxy(context: ProxyCommandContext, argv: readonly string[]): Promise<number> {
  const options = parseResponsesProxyArgs(argv);
  if ("error" in options) {
    context.stderr.write(`${options.error}\n`);
    return 1;
  }
  let key: string;
  try {
    key = await readKey(context.stdin);
  } catch (error) {
    context.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }

  let stop: () => void = () => undefined;
  const stopped = new Promise<void>((resolve) => {
    stop = resolve;
  });
  const server = createServer((request, response) => {
    const address = server.address();
    const listeningPort = typeof address === "object" && address ? address.port : options.port;
    // DNS rebinding and cross-site requests from a web page: only this address may be the Host, and
    // a browser's Origin must be loopback too.
    if (!isLocalProxyRequest(request, listeningPort)) {
      request.resume();
      response.writeHead(403, { "content-type": "text/plain" });
      response.end("Only local clients that address 127.0.0.1 or localhost are served.\n");
      return;
    }
    void handleResponsesRequest(request, response, { ...options, key, stop }).catch(() => {
      if (!response.headersSent) response.writeHead(502, { "content-type": "text/plain" });
      response.end("The upstream request failed.\n");
    });
  });
  try {
    await listen(server, options.port);
  } catch (error) {
    context.stderr.write(`Could not listen on 127.0.0.1:${options.port}: ${(error as NodeJS.ErrnoException).code ?? "error"}\n`);
    return 1;
  }
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : options.port;
  if (options.serverInfo) {
    const temporary = join(dirname(options.serverInfo), `.orvlet-proxy-${process.pid}-${Date.now()}.json`);
    await writeFile(temporary, `${JSON.stringify({ port, pid: process.pid })}\n`, { mode: 0o600 });
    await rename(temporary, options.serverInfo);
  }
  context.stderr.write(`Forwarding http://127.0.0.1:${port}${RESPONSES_PATH} to ${options.upstreamUrl.origin}\n`);
  context.stopSignal?.addEventListener("abort", () => stop(), { once: true });
  await stopped;
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return 0;
}

const LOCAL_HOST_NAMES = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** The Host header names this proxy's own address and port; an Origin, when sent, is loopback. */
export function isLocalProxyRequest(request: Pick<IncomingMessage, "headers">, port: number): boolean {
  const host = request.headers.host?.trim().toLowerCase();
  if (!host) return false;
  const match = /^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/u.exec(host);
  if (!match || !LOCAL_HOST_NAMES.has(match[1]!) || Number(match[2] ?? 80) !== port) return false;
  const origin = request.headers.origin;
  if (origin === undefined) return true;
  try {
    const url = new URL(origin);
    return (url.protocol === "http:" || url.protocol === "https:") && LOCAL_HOST_NAMES.has(url.hostname);
  } catch {
    return false;
  }
}

function listen(server: Server, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
}

async function handleResponsesRequest(
  request: IncomingMessage,
  response: ServerResponse,
  options: ResponsesOptions & { key: string; stop: () => void },
): Promise<void> {
  if (options.httpShutdown && request.method === "GET" && request.url === "/shutdown") {
    response.writeHead(200, { "content-type": "text/plain" });
    response.end("Stopping.\n");
    options.stop();
    return;
  }
  // Only the exact endpoint, without a query string, is forwarded (like Codex's proxy).
  if (request.method !== "POST" || request.url !== RESPONSES_PATH) {
    request.resume();
    response.writeHead(403, { "content-type": "text/plain" });
    response.end("Only POST /v1/responses is forwarded.\n");
    return;
  }
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers)) {
    if (value === undefined || DROPPED_REQUEST_HEADERS.has(name.toLowerCase())) continue;
    headers.set(name, Array.isArray(value) ? value.join(", ") : value);
  }
  headers.set("authorization", `Bearer ${options.key}`);
  const upstream = await fetch(options.upstreamUrl, {
    method: "POST",
    headers,
    body: Buffer.concat(chunks),
    redirect: "manual",
  });
  const responseHeaders: Record<string, string> = {};
  upstream.headers.forEach((value, name) => {
    if (!DROPPED_RESPONSE_HEADERS.has(name.toLowerCase())) responseHeaders[name] = value;
  });
  response.writeHead(upstream.status, responseHeaders);
  if (upstream.body) {
    for await (const chunk of upstream.body) response.write(chunk);
  }
  response.end();
}
