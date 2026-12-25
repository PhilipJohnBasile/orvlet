// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/acp-listen-cli-e2e-row1816.test.ts
// specs/client-protocol-extensions.md "Authenticated local socket transport" (row 1816): the built
// `orvlet acp --listen` process with an isolated home and a scripted model. Needs
// `node apps/orvlet-cli/packages/cli/scripts/build.mjs` first.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { readFile, stat } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { connect } from "node:net";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { CLI_BUNDLE, createIsolatedHome, runCli, startFakeModel } from "./headless-harness.ts";

type Json = Record<string, any>;

function startServer(args: string[], env: NodeJS.ProcessEnv, cwd: string): { child: ChildProcess; stderr: () => string; ready: Promise<string> } {
  const child = spawn(process.execPath, [CLI_BUNDLE, "acp", ...args], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  const ready = new Promise<string>((resolve, reject) => {
    child.stderr!.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
      const match = /listening on (\S+)/u.exec(stderr);
      if (match) resolve(match[1]!);
    });
    child.once("exit", (code) => reject(new Error(`the server exited with ${code}: ${stderr}`)));
    setTimeout(() => reject(new Error(`the server did not start: ${stderr}`)), 60_000).unref();
  });
  return { child, stderr: () => stderr, ready };
}

function unixCall(path: string, messages: Array<Json | ((answers: Json[]) => Json)>): Promise<Json[]> {
  return new Promise((resolve, reject) => {
    const socket = connect(path);
    const answers: Json[] = [];
    let buffer = "";
    let index = 0;
    socket.setEncoding("utf8");
    socket.on("error", reject);
    const sendNext = () => {
      if (index < messages.length) {
        const next = messages[index]!;
        socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: index + 1, ...(typeof next === "function" ? next(answers) : next) })}\n`);
      }
      else {
        socket.end();
        resolve(answers);
      }
    };
    socket.on("connect", sendNext);
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      let newline: number;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const message = JSON.parse(buffer.slice(0, newline)) as Json;
        buffer = buffer.slice(newline + 1);
        if (message.id === index + 1) {
          answers.push(message);
          index += 1;
          sendNext();
        }
      }
    });
  });
}

test("orvlet acp --listen unix:<path> keeps running without standard input, needs a token, serves a turn and stops on SIGTERM", { timeout: 180_000 }, async () => {
  const model = await startFakeModel([{ text: "Hello from the CLI listener." }]);
  const home = await createIsolatedHome(model.port);
  const socketPath = join(tmpdir(), `orvlet-cli-l-${process.pid}.sock`);
  const server = startServer(["--listen", `unix:${socketPath}`], home.env, home.workspace);
  try {
    assert.equal(await server.ready, `unix:${socketPath}`);
    assert.equal((await stat(socketPath)).mode & 0o777, 0o600);
    // standard input is /dev/null (already at EOF) and the server is still up.
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(server.child.exitCode, null, "closing standard input does not stop a listening server");
    const secretPath = join(home.home, ".orvlet", "cli", "acp-listen.secret");
    assert.equal((await stat(secretPath)).mode & 0o777, 0o600);
    const secret = (await readFile(secretPath, "utf8")).trim();
    assert.equal(server.stderr().includes(secret), false, "the secret is never printed");

    const unauth = await unixCall(socketPath, [{ method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } }]);
    assert.equal(unauth[0]!.error.code, -32000);

    const bearer = await runCli(["acp", "--print-token"], { env: home.env, cwd: home.workspace });
    assert.equal(bearer.code, 0, bearer.stderr);
    const token = bearer.stdout.trim();
    assert.match(token, /^orvlet-acp\.v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u);
    assert.equal(token.includes(secret), false);
    const answers = await unixCall(socketPath, [
      { method: "_orvlet/authenticate", params: { token } },
      { method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } },
      { method: "session/new", params: { cwd: home.workspace, mcpServers: [] } },
    ]);
    assert.deepEqual(answers[0]!.result, { authenticated: true, tokenKind: "signed" });
    assert.equal(answers[1]!.result.protocolVersion, 1);
    const sessionId = answers[2]!.result.sessionId as string;
    const turn = await unixCall(socketPath, [
      { method: "_orvlet/authenticate", params: { token: secret } },
      { method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } },
      { method: "session/new", params: { cwd: home.workspace, mcpServers: [] } },
    ]);
    const secondSession = turn[2]!.result.sessionId as string;
    assert.notEqual(secondSession, sessionId);
    // A whole turn over the socket with the capability token.
    const prompted = await unixCall(socketPath, [
      { method: "_orvlet/authenticate", params: { token: secret } },
      { method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } },
      { method: "session/new", params: { cwd: home.workspace, mcpServers: [] } },
      (answers) => ({ method: "session/prompt", params: { sessionId: answers[2]!.result.sessionId, prompt: [{ type: "text", text: "Say hello" }] } }),
    ]);
    assert.deepEqual(prompted[3]!.result, { stopReason: "end_turn" }, JSON.stringify(prompted[3]));
    assert.match(JSON.stringify(model.turnRequests.at(-1)), /Say hello/u);

    server.child.kill("SIGTERM");
    const [code] = (await once(server.child, "exit")) as [number | null];
    assert.ok(code === 143 || code === 0, `exit code ${code}`);
    await assert.rejects(stat(socketPath), "the socket is removed on exit");
  } finally {
    if (server.child.exitCode === null) server.child.kill("SIGKILL");
    await model.close();
    await home.cleanup();
  }
});

test("orvlet acp --listen ws://127.0.0.1:0 prints its port, answers probes and refuses a browser origin", { timeout: 120_000 }, async () => {
  const model = await startFakeModel([]);
  const home = await createIsolatedHome(model.port);
  const server = startServer(["--listen", "ws://127.0.0.1:0"], home.env, home.workspace);
  try {
    const address = await server.ready;
    const port = Number(/^ws:\/\/127\.0\.0\.1:(\d+)$/u.exec(address)![1]);
    assert.ok(port > 0);
    const get = (path: string, headers: Record<string, string> = {}) =>
      new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = httpRequest({ host: "127.0.0.1", port, path, headers }, (response) => {
          let body = "";
          response.setEncoding("utf8");
          response.on("data", (chunk: string) => (body += chunk));
          response.on("end", () => resolve({ status: response.statusCode ?? 0, body }));
        });
        req.on("error", reject);
        req.end();
      });
    assert.deepEqual(await get("/healthz"), { status: 200, body: '{"status":"ok"}' });
    assert.deepEqual(await get("/readyz"), { status: 200, body: '{"status":"ready"}' });
    const upgrade = await new Promise<number>((resolve, reject) => {
      const req = httpRequest({
        host: "127.0.0.1",
        port,
        path: "/",
        headers: { Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": Buffer.alloc(16, 7).toString("base64"), Origin: "http://localhost:3000" },
      });
      req.on("response", (response) => resolve(response.statusCode ?? 0));
      req.on("upgrade", () => resolve(101));
      req.on("error", reject);
      req.end();
    });
    assert.equal(upgrade, 403, "a browser-origin handshake is rejected");
    server.child.kill("SIGTERM");
    await once(server.child, "exit");
  } finally {
    if (server.child.exitCode === null) server.child.kill("SIGKILL");
    await model.close();
    await home.cleanup();
  }
});

test("--listen rejects non-loopback and malformed addresses before listening", { timeout: 60_000 }, async () => {
  const home = await createIsolatedHome();
  try {
    for (const bad of ["ws://0.0.0.0:7000", "tcp://127.0.0.1:1", "unix:relative.sock"]) {
      const result = await runCli(["acp", "--listen", bad], { env: home.env, cwd: home.workspace, timeoutMs: 30_000 });
      assert.equal(result.code, 1, `${bad}: ${result.stderr}`);
      assert.match(result.stderr, /--listen/u);
    }
  } finally {
    await home.cleanup();
  }
});
