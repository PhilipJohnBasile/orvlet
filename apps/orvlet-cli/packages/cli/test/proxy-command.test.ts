// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/proxy-command.test.ts
// specs/internal-transport-proxies.md: `orvlet proxy stdio-to-uds` over a real Unix domain socket,
// and `orvlet proxy responses` in front of a local fake Responses server. Nothing leaves 127.0.0.1.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer as createHttpServer, request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import test, { after, before } from "node:test";
import { runLightCommand } from "../src/light-commands.js";
import { isLightCommandInvocation } from "../src/mcp-serve/invocation.js";

let directory: string;

before(async () => {
  // A short base keeps socket paths under the 104-byte limit of macOS.
  directory = await mkdtemp(join(tmpdir(), "orvp-"));
});

after(async () => {
  await rm(directory, { recursive: true, force: true });
});

function capture() {
  let text = "";
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      text += chunk.toString();
      callback();
    },
  });
  return { stream, text: () => text };
}

function run(argv: string[], stdin: NodeJS.ReadableStream, stopSignal?: AbortSignal) {
  const stdout = capture();
  const stderr = capture();
  const exit = runLightCommand({
    argv,
    stdin,
    stdout: stdout.stream,
    stderr: stderr.stream,
    env: {},
    cwd: () => directory,
    version: "test",
    ...(stopSignal ? { stopSignal } : {}),
  });
  return { exit, stdout, stderr };
}

async function waitForFile(path: string): Promise<string> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const text = await readFile(path, "utf8").catch(() => undefined);
    if (text) return text;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${path}`);
}

test("proxy is dispatched as a light command", () => {
  assert.equal(isLightCommandInvocation(["proxy", "stdio-to-uds", "/tmp/x.sock"]), true);
});

test("stdio-to-uds relays stdin to the socket and the socket's reply to stdout", async () => {
  const socketPath = join(directory, "echo.sock");
  const received: string[] = [];
  const server = createNetServer((socket) => {
    let data = "";
    socket.on("data", (chunk) => {
      data += chunk.toString();
    });
    socket.on("end", () => {
      received.push(data);
      socket.end(data.toUpperCase());
    });
  });
  server.listen(socketPath);
  await once(server, "listening");
  try {
    const stdin = new PassThrough();
    const { exit, stdout } = run(["proxy", "stdio-to-uds", socketPath], stdin);
    stdin.end('{"jsonrpc":"2.0","method":"ping"}\n');
    assert.equal(await exit, 0);
    assert.deepEqual(received, ['{"jsonrpc":"2.0","method":"ping"}\n']);
    assert.equal(stdout.text(), '{"JSONRPC":"2.0","METHOD":"PING"}\n');
  } finally {
    server.close();
  }
});

test("stdio-to-uds fails without retrying when the socket does not exist", async () => {
  const { exit, stderr } = run(["proxy", "stdio-to-uds", join(directory, "missing.sock")], new PassThrough());
  assert.equal(await exit, 1);
  assert.match(stderr.text(), /Could not use the socket .*ENOENT/u);
});

test("responses holds the key: only POST /v1/responses is forwarded, with the key injected", async () => {
  const seen: { method?: string; url?: string; headers: IncomingHttpHeaders; body: string }[] = [];
  const upstream = createHttpServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => {
      body += chunk.toString();
    });
    request.on("end", () => {
      seen.push({ method: request.method, url: request.url, headers: request.headers, body });
      response.writeHead(201, { "content-type": "application/json", "x-upstream": "yes" });
      response.end(JSON.stringify({ id: "resp_1", echoed: JSON.parse(body) }));
    });
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const upstreamPort = (upstream.address() as { port: number }).port;
  const serverInfo = join(directory, "server-info.json");
  const stop = new AbortController();
  const stdin = new PassThrough();
  const { exit, stderr } = run(
    [
      "proxy",
      "responses",
      "--upstream-url",
      `http://127.0.0.1:${upstreamPort}/api/v1/responses`,
      "--server-info",
      serverInfo,
    ],
    stdin,
    stop.signal,
  );
  stdin.end("sk-test-secret\n");
  try {
    const info = JSON.parse(await waitForFile(serverInfo)) as { port: number; pid: number };
    assert.equal(info.pid, process.pid);
    const base = `http://127.0.0.1:${info.port}`;

    const forwarded = await fetch(`${base}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer client-supplied" },
      body: JSON.stringify({ model: "m", input: "hi" }),
    });
    assert.equal(forwarded.status, 201);
    assert.equal(forwarded.headers.get("x-upstream"), "yes");
    assert.deepEqual(await forwarded.json(), { id: "resp_1", echoed: { model: "m", input: "hi" } });
    assert.equal(seen.length, 1);
    assert.equal(seen[0]!.url, "/api/v1/responses");
    assert.equal(seen[0]!.headers.authorization, "Bearer sk-test-secret");

    for (const [method, path] of [
      ["GET", "/v1/responses"],
      ["POST", "/v1/responses?stream=true"],
      ["POST", "/v1/chat/completions"],
      ["GET", "/shutdown"],
    ] as const) {
      const refused = await fetch(`${base}${path}`, { method, ...(method === "POST" ? { body: "{}" } : {}) });
      assert.equal(refused.status, 403, `${method} ${path}`);
    }
    assert.equal(seen.length, 1, "refused requests never reach the upstream");

    // DNS rebinding (another Host) and a web page's cross-site POST (a foreign Origin) are refused.
    const rawPost = (headers: Record<string, string>) =>
      new Promise<number>((resolve, reject) => {
        const request = httpRequest(
          { host: "127.0.0.1", port: info.port, path: "/v1/responses", method: "POST", headers: { "content-type": "text/plain", ...headers } },
          (response) => {
            response.resume();
            resolve(response.statusCode ?? 0);
          },
        );
        request.on("error", reject);
        request.end("{}");
      });
    assert.equal(await rawPost({ host: `rebound.example:${info.port}` }), 403);
    assert.equal(await rawPost({ host: `127.0.0.1:${info.port + 1}` }), 403);
    assert.equal(await rawPost({ host: `127.0.0.1:${info.port}`, origin: "https://evil.example" }), 403);
    assert.equal(await rawPost({ host: `localhost:${info.port}`, origin: `http://localhost:${info.port}` }), 201);
    assert.equal(seen.length, 2, "only the local request reached the upstream");
    assert.doesNotMatch(stderr.text(), /sk-test-secret/u);
  } finally {
    stop.abort();
    assert.equal(await exit, 0);
    upstream.close();
  }
});

test("responses refuses a missing upstream, credentials in the URL and an empty key", async () => {
  const cases: [string[], string, RegExp][] = [
    [["proxy", "responses"], "key\n", /--upstream-url is required/u],
    [["proxy", "responses", "--upstream-url", "http://user:pw@127.0.0.1:1/"], "key\n", /must not contain credentials/u],
    [["proxy", "responses", "--upstream-url", "http://127.0.0.1:1/"], "", /Pass the API key on stdin/u],
  ];
  for (const [argv, key, message] of cases) {
    const stdin = new PassThrough();
    const { exit, stderr } = run(argv, stdin);
    stdin.end(key);
    assert.equal(await exit, 1);
    assert.match(stderr.text(), message);
  }
});

test("--http-shutdown lets a client stop the proxy", async () => {
  const serverInfo = join(directory, "shutdown-info.json");
  const stdin = new PassThrough();
  const { exit } = run(
    ["proxy", "responses", "--upstream-url", "http://127.0.0.1:9/", "--server-info", serverInfo, "--http-shutdown"],
    stdin,
  );
  stdin.end("key\n");
  const info = JSON.parse(await waitForFile(serverInfo)) as { port: number };
  const response = await fetch(`http://127.0.0.1:${info.port}/shutdown`);
  assert.equal(response.status, 200);
  assert.equal(await exit, 0);
});
