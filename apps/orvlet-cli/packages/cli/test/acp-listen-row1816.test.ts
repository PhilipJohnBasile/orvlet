// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/acp-listen-row1816.test.ts
// specs/client-protocol-extensions.md "Authenticated local socket transport" (row 1816): the Unix
// socket and loopback WebSocket transports of `orvlet acp --listen` against the real ACP server and
// runtime with a scripted model, in-process.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { request as httpRequest } from "node:http";
import { connect, type Socket } from "node:net";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { PassThrough } from "node:stream";
import test, { after, before } from "node:test";
import { runOrvletAcpAgent, type RunOrvletAcpAgentOptions } from "../../bootstrap/src/acp/entrypoint.ts";
import { AcpConnection } from "../../bootstrap/src/acp/connection.ts";
import { loadAcpListenSecret, mintAcpBearerToken, resolveAcpListenSecretPath, verifyAcpToken } from "../../bootstrap/src/acp/listener-auth.ts";
import { createAcpHome, startFakeModel, type AcpHome, type FakeModel } from "../../bootstrap/test/acp-harness.ts";
import { createAcpListenerFactory, isLoopbackHost, parseListenAddress, type ListeningInfo } from "../src/acp-listen/listener.ts";
import { parseGlobalArgs } from "../src/arguments.ts";
import { headlessFlagScopeError } from "../src/run-options.ts";

let model: FakeModel;
let home: AcpHome;

before(async () => {
  model = await startFakeModel([]);
  home = await createAcpHome(model.port);
});

after(async () => {
  await model.close();
  await home.cleanup();
});

type Json = Record<string, unknown>;

/** Starts the agent process part in this test process with a listener, returning how to stop it. */
async function startListener(address: string, options: Partial<RunOrvletAcpAgentOptions> = {}) {
  const abort = new AbortController();
  let listening!: (info: ListeningInfo) => void;
  const ready = new Promise<ListeningInfo>((resolve) => (listening = resolve));
  const server = runOrvletAcpAgent({
    env: { ...home.env },
    stderr: { write: () => true } as never,
    version: "test",
    lifecycle: { signal: abort.signal, requestShutdown: () => undefined },
    listener: createAcpListenerFactory(parseListenAddress(address), listening),
    ...options,
  });
  const info = await Promise.race([ready, server.then(() => Promise.reject(new Error("the listener ended before listening")))]);
  return {
    info,
    stop: async () => {
      abort.abort();
      await server;
    },
  };
}

/** A line-delimited JSON-RPC client over any duplex-ish transport. */
class LineClient {
  readonly messages: Json[] = [];
  private nextId = 1;
  private readonly waiting = new Map<number, (message: Json) => void>();
  closed = false;
  constructor(
    private readonly write: (line: string) => void,
    onClose: (listener: () => void) => void,
  ) {
    onClose(() => (this.closed = true));
  }
  feed(line: string) {
    if (!line.trim()) return;
    const message = JSON.parse(line) as Json;
    if (typeof message.id === "number" && this.waiting.has(message.id)) {
      this.waiting.get(message.id)!(message);
      this.waiting.delete(message.id);
    } else this.messages.push(message);
  }
  call(method: string, params?: unknown): Promise<Json> {
    const id = this.nextId++;
    const response = new Promise<Json>((resolve) => this.waiting.set(id, resolve));
    this.write(JSON.stringify({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) }));
    return response;
  }
  async waitFor(predicate: () => boolean, timeoutMs = 15_000) {
    const started = Date.now();
    while (!predicate()) {
      if (Date.now() - started > timeoutMs) throw new Error("timed out");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
}

function unixClient(path: string): Promise<LineClient & { socket: Socket }> {
  return new Promise((resolve, reject) => {
    const socket = connect(path);
    socket.once("error", reject);
    socket.once("connect", () => {
      let buffer = "";
      const client = new LineClient((line) => socket.write(`${line}\n`), (listener) => socket.on("close", listener)) as LineClient & { socket: Socket };
      client.socket = socket;
      socket.setEncoding("utf8");
      socket.on("data", (chunk: string) => {
        buffer += chunk;
        let index: number;
        while ((index = buffer.indexOf("\n")) >= 0) {
          client.feed(buffer.slice(0, index));
          buffer = buffer.slice(index + 1);
        }
      });
      socket.on("error", () => undefined);
      resolve(client);
    });
  });
}

// ---- a tiny RFC 6455 client for the tests -------------------------------------------------------

function maskedFrame(opcode: number, payload: Buffer, mask = true): Buffer {
  const header: number[] = [0x80 | opcode];
  const lengthByte = mask ? 0x80 : 0;
  if (payload.length < 126) header.push(lengthByte | payload.length);
  else header.push(lengthByte | 126, payload.length >> 8, payload.length & 0xff);
  const key = randomBytes(4);
  const body = mask ? Buffer.from(payload.map((byte, index) => byte ^ key[index % 4]!)) : payload;
  return Buffer.concat([Buffer.from(header), mask ? key : Buffer.alloc(0), body]);
}

interface WsOpened {
  client: LineClient;
  socket: Socket;
  closeCodes: number[];
  rawFrames: Buffer[];
}

function wsConnect(port: number, headers: Record<string, string> = {}): Promise<WsOpened | { status: number; body: string; headers: Record<string, string | string[] | undefined> }> {
  return new Promise((resolve, reject) => {
    const key = randomBytes(16).toString("base64");
    const req = httpRequest({
      host: "127.0.0.1",
      port,
      path: "/",
      headers: { Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": key, ...headers },
    });
    req.once("response", (response) => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (chunk: string) => (body += chunk));
      response.on("end", () => resolve({ status: response.statusCode ?? 0, body, headers: response.headers }));
    });
    req.once("upgrade", (response, socket, head) => {
      assert.equal(response.headers["sec-websocket-accept"], createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64"));
      const closeCodes: number[] = [];
      const rawFrames: Buffer[] = [];
      const client = new LineClient((line) => socket.write(maskedFrame(0x1, Buffer.from(line))), (listener) => socket.on("close", listener));
      let buffer: Buffer = Buffer.from(head);
      const parse = () => {
        for (;;) {
          if (buffer.length < 2) return;
          const opcode = buffer[0]! & 0x0f;
          let length = buffer[1]! & 0x7f;
          let offset = 2;
          if (length === 126) {
            if (buffer.length < 4) return;
            length = buffer.readUInt16BE(2);
            offset = 4;
          }
          if (buffer.length < offset + length) return;
          const payload = buffer.subarray(offset, offset + length);
          buffer = buffer.subarray(offset + length);
          rawFrames.push(Buffer.from(payload));
          if (opcode === 0x1) client.feed(payload.toString("utf8"));
          if (opcode === 0x8) closeCodes.push(payload.length >= 2 ? payload.readUInt16BE(0) : 1005);
        }
      };
      socket.on("data", (chunk: Buffer) => {
        buffer = Buffer.concat([buffer, chunk]);
        parse();
      });
      socket.on("error", () => undefined);
      parse();
      resolve({ client, socket, closeCodes, rawFrames });
    });
    req.once("error", reject);
    req.end();
  });
}

const isOpened = (value: Awaited<ReturnType<typeof wsConnect>>): value is WsOpened => "client" in value;
const errorCode = (message: Json) => (message.error as { code: number } | undefined)?.code;

function readOnly<T>(promise: Promise<T>): Promise<T> {
  return promise;
}

// -------------------------------------------------------------------------------------------------

test("--listen addresses: only a Unix socket path and loopback WebSocket are accepted; flags are scoped to acp", () => {
  assert.deepEqual(parseListenAddress("unix:/tmp/a.sock"), { kind: "unix", path: "/tmp/a.sock" });
  assert.deepEqual(parseListenAddress("ws://127.0.0.1:0"), { kind: "ws", host: "127.0.0.1", port: 0 });
  assert.deepEqual(parseListenAddress("ws://localhost:8123"), { kind: "ws", host: "127.0.0.1", port: 8123 });
  for (const bad of ["ws://0.0.0.0:80", "ws://192.168.1.5:9000", "wss://127.0.0.1:1", "tcp://127.0.0.1:1", "unix:relative.sock", "http://127.0.0.1:80", "", "ws://127.0.0.1:99999"]) {
    assert.throws(() => parseListenAddress(bad), /--listen/u, bad);
  }
  assert.equal(isLoopbackHost("127.0.0.1:4000"), true);
  assert.equal(isLoopbackHost("localhost"), true);
  assert.equal(isLoopbackHost("[::1]:4000"), true);
  assert.equal(isLoopbackHost("evil.example:4000"), false);
  assert.equal(isLoopbackHost("127.0.0.1.evil.example"), false);
  assert.equal(isLoopbackHost(undefined), false);
  const scope = (argv: string[]) => {
    const parsed = parseGlobalArgs(argv);
    return headlessFlagScopeError(parsed.values, parsed.positionals[0] ?? "tui");
  };
  assert.equal(scope(["acp", "--listen", "unix:/tmp/a.sock"]), undefined);
  assert.equal(scope(["acp", "--print-token"]), undefined);
  assert.match(scope(["exec", "--listen", "unix:/tmp/a.sock", "x"]) ?? "", /only be used with acp/u);
  assert.match(scope(["tui", "--print-token"]) ?? "", /only be used with acp/u);
});

test("tokens: the capability token and signed bearer tokens verify; forged, expired and malformed ones do not", async () => {
  const secret = await loadAcpListenSecret(home.env);
  const path = resolveAcpListenSecretPath(home.env);
  assert.equal((await stat(path)).mode & 0o777, 0o600, "the secret file is private to the user");
  assert.deepEqual(await loadAcpListenSecret(home.env), secret, "the same secret on every start");
  const capability = (await readFile(path, "utf8")).trim();
  assert.equal(verifyAcpToken(secret, capability), "capability");
  const signed = mintAcpBearerToken(secret, { ttlSeconds: 60 });
  assert.equal(verifyAcpToken(secret, signed), "signed");
  assert.equal(verifyAcpToken(secret, mintAcpBearerToken(secret, { ttlSeconds: 60, now: Date.now() - 120_000 })), undefined, "expired");
  const [prefix, version, payload, signature] = signed.split(".");
  assert.equal(verifyAcpToken(secret, [prefix, version, payload, `${signature!.slice(0, -2)}AA`].join(".")), undefined, "tampered signature");
  const forgedPayload = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 99999, jti: "forgedjti" })).toString("base64url");
  assert.equal(verifyAcpToken(secret, [prefix, version, forgedPayload, signature].join(".")), undefined, "payload changed after signing");
  assert.equal(verifyAcpToken(randomBytes(32), signed), undefined, "signed with another secret");
  for (const bad of [undefined, "", "abc", capability.slice(0, 10), `${capability}0`, "orvlet-acp.v1.x.y", "a.b.c.d"]) assert.equal(verifyAcpToken(secret, bad), undefined, String(bad));
  assert.ok(mintAcpBearerToken(secret, { ttlSeconds: 10 ** 9 }).length > 0);
  // The secret never appears in a signed token.
  assert.equal(signed.includes(capability), false);
});

test("a Unix socket listener requires a token before initialize, then serves the whole protocol", { timeout: 180_000 }, async () => {
  const socketPath = join(tmpdir(), `orvlet-l-${process.pid}-${Date.now() % 100000}.sock`);
  const listener = await startListener(`unix:${socketPath}`);
  try {
    assert.equal(listener.info.address, `unix:${socketPath}`);
    assert.equal((await stat(socketPath)).mode & 0o777, 0o600, "the socket is private to the user");
    const secret = await loadAcpListenSecret(home.env);
    const capability = secret.toString("hex");

    // Probes work before authentication and carry no data.
    const probe = await unixClient(socketPath);
    assert.deepEqual((await probe.call("_orvlet/health")).result, { status: "ok" });
    assert.deepEqual((await probe.call("_orvlet/ready")).result, { status: "ready" });
    // Anything else is refused until a token is presented.
    const first = await probe.call("initialize", { protocolVersion: 1, clientCapabilities: {} });
    assert.equal(errorCode(first), -32000);
    assert.match((first.error as { message: string }).message, /Unauthenticated/u);
    const sessionBefore = await probe.call("session/new", { cwd: home.workspace, mcpServers: [] });
    assert.equal(errorCode(sessionBefore), -32000, "no session can be created without authenticating");
    const wrong = await probe.call("_orvlet/authenticate", { token: "0".repeat(64) });
    assert.equal(errorCode(wrong), -32000);
    // The third failure closes the connection.
    await probe.waitFor(() => probe.closed);
    assert.equal(probe.closed, true);

    // The capability token authenticates; then the normal protocol runs, including a turn.
    const client = await unixClient(socketPath);
    assert.deepEqual((await client.call("_orvlet/authenticate", { token: capability })).result, { authenticated: true, tokenKind: "capability" });
    const init = await client.call("initialize", { protocolVersion: 1, clientCapabilities: {}, _meta: { orvlet: { experimentalApi: true } } });
    assert.equal(init.error, undefined, JSON.stringify(init.error));
    const created = await client.call("session/new", { cwd: home.workspace, mcpServers: [] });
    const sessionId = (created.result as { sessionId: string }).sessionId;
    model.script.push({ text: ["Hello over the socket."] });
    const prompted = await client.call("session/prompt", { sessionId, prompt: [{ type: "text", text: "Say hello" }] });
    assert.deepEqual(prompted.result, { stopReason: "end_turn" }, JSON.stringify(prompted.error));
    assert.ok(client.messages.some((message) => message.method === "session/update" && JSON.stringify(message).includes("Hello over the socket.")), "updates stream over the socket");
    client.socket.end();

    // A signed bearer token works too, and an expired or tampered one does not.
    const bearer = await unixClient(socketPath);
    assert.deepEqual((await bearer.call("_orvlet/authenticate", { token: mintAcpBearerToken(secret) })).result, { authenticated: true, tokenKind: "signed" });
    assert.equal((await bearer.call("initialize", { protocolVersion: 1, clientCapabilities: {} })).error, undefined);
    bearer.socket.end();
    const expired = await unixClient(socketPath);
    assert.equal(errorCode(await expired.call("_orvlet/authenticate", { token: mintAcpBearerToken(secret, { ttlSeconds: 5, now: Date.now() - 60_000 }) })), -32000);
    expired.socket.end();

    // A notification before authentication is ignored (it has no reply to carry an error).
    const quiet = await unixClient(socketPath);
    quiet.socket.write(`${JSON.stringify({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "x" } })}\n`);
    assert.equal(errorCode(await quiet.call("initialize", { protocolVersion: 1, clientCapabilities: {} })), -32000);
    quiet.socket.end();
  } finally {
    await listener.stop();
  }
  await assert.rejects(stat(socketPath), "the socket path is removed when the listener stops");
});

test("connections over the limit get a retryable busy error and are closed, never silently dropped", { timeout: 120_000 }, async () => {
  const socketPath = join(tmpdir(), `orvlet-b-${process.pid}-${Date.now() % 100000}.sock`);
  const listener = await startListener(`unix:${socketPath}`);
  try {
    const open: Array<LineClient & { socket: Socket }> = [];
    for (let index = 0; index < 4; index += 1) {
      const client = await unixClient(socketPath);
      assert.deepEqual((await client.call("_orvlet/health")).result, { status: "ok" });
      open.push(client);
    }
    const fifth = await unixClient(socketPath);
    await fifth.waitFor(() => fifth.messages.length > 0 && fifth.closed);
    const busy = fifth.messages[0]!.error as { code: number; data: { retryable: boolean; retryAfterMs: number } };
    assert.equal(busy.code, -32001);
    assert.equal(busy.data.retryable, true);
    assert.ok(busy.data.retryAfterMs > 0);
    // Releasing a slot lets the next client in.
    open[0]!.socket.end();
    await open[0]!.waitFor(() => open[0]!.closed);
    await new Promise((resolve) => setTimeout(resolve, 200));
    const sixth = await unixClient(socketPath);
    assert.deepEqual((await sixth.call("_orvlet/health")).result, { status: "ok" });
    for (const client of [...open.slice(1), sixth]) client.socket.end();
  } finally {
    await listener.stop();
  }
});

test("requests over the in-flight limit get a retryable busy error while the others complete", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const lines: Json[] = [];
  let buffer = "";
  output.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    let index: number;
    while ((index = buffer.indexOf("\n")) >= 0) {
      lines.push(JSON.parse(buffer.slice(0, index)) as Json);
      buffer = buffer.slice(index + 1);
    }
  });
  const release: Array<() => void> = [];
  const connection = new AcpConnection(input, output, undefined, { maxInFlight: 2, retryAfterMs: 250 });
  connection.start({
    handleNotification: () => undefined,
    handleRequest: (method) => new Promise((resolve) => release.push(() => resolve({ done: method }))),
  });
  for (const id of [1, 2, 3]) input.write(`${JSON.stringify({ jsonrpc: "2.0", id, method: `m${id}` })}\n`);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.deepEqual(lines, [{ jsonrpc: "2.0", id: 3, error: { code: -32001, message: "The server is busy; retry the request.", data: { retryable: true, retryAfterMs: 250 } } }]);
  release.splice(0).forEach((done) => done());
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(lines.slice(1).map((line) => line.id).sort(), [1, 2], "the admitted requests were answered");
  input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 4, method: "m4" })}\n`);
  await new Promise((resolve) => setTimeout(resolve, 50));
  release.splice(0).forEach((done) => done());
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(lines.at(-1)!.id, 4, "a retry after the slots freed is served");
  input.end();
  await readOnly(connection.waitForClose());
});

test("a loopback WebSocket listener rejects browser origins and foreign hosts, answers probes, and serves the protocol after authentication", { timeout: 180_000 }, async () => {
  const listener = await startListener("ws://127.0.0.1:0");
  const port = listener.info.port!;
  try {
    assert.equal(listener.info.address, `ws://127.0.0.1:${port}`);
    const secret = await loadAcpListenSecret(home.env);

    // Probes.
    const probe = async (path: string) =>
      new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = httpRequest({ host: "127.0.0.1", port, path }, (response) => {
          let body = "";
          response.setEncoding("utf8");
          response.on("data", (chunk: string) => (body += chunk));
          response.on("end", () => resolve({ status: response.statusCode ?? 0, body }));
        });
        req.on("error", reject);
        req.end();
      });
    assert.deepEqual(await probe("/healthz"), { status: 200, body: '{"status":"ok"}' });
    assert.deepEqual(await probe("/readyz"), { status: 200, body: '{"status":"ready"}' });
    assert.equal((await probe("/anything")).status, 404);

    // A browser always sends Origin: rejected before any upgrade.
    const withOrigin = await wsConnect(port, { Origin: "https://evil.example" });
    assert.ok(!isOpened(withOrigin));
    assert.equal(withOrigin.status, 403);
    assert.match(withOrigin.body, /Browser-origin handshakes are rejected/u);
    const rebinding = await wsConnect(port, { Host: `evil.example:${port}` });
    assert.ok(!isOpened(rebinding));
    assert.equal(rebinding.status, 403);

    // Without a token nothing is served; the connection closes after repeated failures.
    const anonymous = await wsConnect(port);
    assert.ok(isOpened(anonymous));
    assert.equal(errorCode(await anonymous.client.call("initialize", { protocolVersion: 1, clientCapabilities: {} })), -32000);
    assert.deepEqual((await anonymous.client.call("_orvlet/health")).result, { status: "ok" });

    // A message-level capability token authenticates.
    assert.deepEqual((await anonymous.client.call("_orvlet/authenticate", { token: secret.toString("hex") })).result, { authenticated: true, tokenKind: "capability" });
    const init = await anonymous.client.call("initialize", { protocolVersion: 1, clientCapabilities: {} });
    assert.equal(init.error, undefined, JSON.stringify(init.error));
    const created = await anonymous.client.call("session/new", { cwd: home.workspace, mcpServers: [] });
    const sessionId = (created.result as { sessionId: string }).sessionId;
    model.script.push({ text: ["Hello over WebSocket."] });
    const prompted = await anonymous.client.call("session/prompt", { sessionId, prompt: [{ type: "text", text: "Say hello" }] });
    assert.deepEqual(prompted.result, { stopReason: "end_turn" }, JSON.stringify(prompted.error));
    assert.ok(anonymous.client.messages.some((message) => message.method === "session/update" && JSON.stringify(message).includes("Hello over WebSocket.")));
    anonymous.socket.end();

    // A bearer token on the upgrade request authenticates before the first message.
    const bearer = await wsConnect(port, { Authorization: `Bearer ${mintAcpBearerToken(secret)}` });
    assert.ok(isOpened(bearer));
    assert.equal((await bearer.client.call("initialize", { protocolVersion: 1, clientCapabilities: {} })).error, undefined);
    bearer.socket.end();
    const badBearer = await wsConnect(port, { Authorization: "Bearer nonsense" });
    assert.ok(isOpened(badBearer));
    assert.equal(errorCode(await badBearer.client.call("initialize", { protocolVersion: 1, clientCapabilities: {} })), -32000);
    badBearer.socket.end();

    // Protocol hygiene of the framing: unmasked frames and binary frames close the connection.
    const unmasked = await wsConnect(port);
    assert.ok(isOpened(unmasked));
    unmasked.socket.write(maskedFrame(0x1, Buffer.from('{"jsonrpc":"2.0","id":1,"method":"_orvlet/health"}'), false));
    await unmasked.client.waitFor(() => unmasked.closeCodes.length > 0);
    assert.deepEqual(unmasked.closeCodes, [1002]);
    const binary = await wsConnect(port);
    assert.ok(isOpened(binary));
    binary.socket.write(maskedFrame(0x2, Buffer.from([1, 2, 3])));
    await binary.client.waitFor(() => binary.closeCodes.length > 0);
    assert.deepEqual(binary.closeCodes, [1003]);
    // A pretty-printed message (newlines inside) is still one message.
    const pretty = await wsConnect(port);
    assert.ok(isOpened(pretty));
    pretty.socket.write(maskedFrame(0x1, Buffer.from('{\n  "jsonrpc": "2.0",\n  "id": 77,\n  "method": "_orvlet/health"\n}')));
    await pretty.client.waitFor(() => pretty.client.messages.length > 0);
    assert.deepEqual(pretty.client.messages[0], { jsonrpc: "2.0", id: 77, result: { status: "ok" } });
    pretty.socket.end();
  } finally {
    await listener.stop();
  }
});

test("WebSocket connections over the limit are answered with HTTP 503 and a retryable JSON-RPC error", { timeout: 120_000 }, async () => {
  const listener = await startListener("ws://127.0.0.1:0");
  const port = listener.info.port!;
  try {
    const open: WsOpened[] = [];
    for (let index = 0; index < 4; index += 1) {
      const peer = await wsConnect(port);
      assert.ok(isOpened(peer));
      assert.deepEqual((await peer.client.call("_orvlet/health")).result, { status: "ok" });
      open.push(peer);
    }
    const fifth = await wsConnect(port);
    assert.ok(!isOpened(fifth));
    assert.equal(fifth.status, 503);
    assert.equal(fifth.headers["retry-after"], "1");
    const body = JSON.parse(fifth.body) as { error: { code: number; data: { retryable: boolean } } };
    assert.equal(body.error.code, -32001);
    assert.equal(body.error.data.retryable, true);
    for (const peer of open) peer.socket.end();
  } finally {
    await listener.stop();
  }
});

test("the listener refuses to start twice on one socket and never removes a live server's socket", { timeout: 120_000 }, async () => {
  const socketPath = join(tmpdir(), `orvlet-d-${process.pid}-${Date.now() % 100000}.sock`);
  const first = await startListener(`unix:${socketPath}`);
  try {
    const second = runOrvletAcpAgent({
      env: { ...home.env },
      stderr: { write: () => true } as never,
      version: "test",
      listener: createAcpListenerFactory(parseListenAddress(`unix:${socketPath}`)),
    });
    await assert.rejects(second, /Another server is listening/u);
    const client = await unixClient(socketPath);
    assert.deepEqual((await client.call("_orvlet/health")).result, { status: "ok" }, "the first listener still serves");
    client.socket.end();
  } finally {
    await first.stop();
  }
});
