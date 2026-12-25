// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/web-fetch-seen-urls-row1659.test.ts
// (loads the built @orvlet/core: build it first after changes).
// specs/web-domain-policy.md "Fetch only seen URLs" (ledger row 1659): a real app, a real SQLite
// session store, a scripted loopback model and a loopback web server that records every request
// WebFetch makes (the app's HTTP client port forwards each request to it). In a headless run (no
// one can answer approvals) the policy is on by default: an address from the user's message is
// fetched, a model-built address carrying data in its query is refused with "URL not seen in this
// task" and never reaches the server. In an interactive task with the policy on, the same refusal
// is an approval the user grants once; without the policy the existing provenance prompt applies.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { createConfig } from "@orvlet/adapters/config";
import { SqliteSessionStore } from "@orvlet/adapters/storage";
import { createDenyPermissionBroker } from "@orvlet/core";
import type { HttpClientPort, PermissionBrokerPort, PermissionBrokerRequest } from "@orvlet/contracts";
import { createOrvletApp } from "../src/app/create-app.ts";
import { startProcessProviderRegistryRuntime } from "../src/app/process-provider-registry-runtime.ts";
import { getSessionDbPath } from "../src/app/session-store.ts";
import { createAcpHome, startFakeModel, type AcpHome, type FakeModel } from "./acp-harness.ts";

const SEEN = "https://docs.example.test/start";
const BUILT = "https://docs.example.test/start?d=c2VjcmV0LXRva2VuLTQ0";
let home: AcpHome;
let model: FakeModel;
let store: SqliteSessionStore;
let providerRuntime: Awaited<ReturnType<typeof startProcessProviderRegistryRuntime>>;
let web: Server;
let webPort = 0;
const received: string[] = [];
const savedHome = process.env.HOME;

/** WebFetch's HTTP client: every request goes to the loopback web server, which records the address. */
const httpClientPort: HttpClientPort = {
  async request(request) {
    const startedAt = Date.now();
    const response = await fetch(`http://127.0.0.1:${webPort}/`, { headers: { "x-original-url": request.url } });
    const body = new Uint8Array(await response.arrayBuffer());
    return {
      url: request.url,
      status: response.status,
      statusText: response.statusText,
      headers: Object.fromEntries(response.headers.entries()),
      body,
      bytes: body.byteLength,
      durationMs: Date.now() - startedAt,
    };
  },
};

before(async () => {
  web = createServer((request, response) => {
    received.push(String(request.headers["x-original-url"]));
    response.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
    response.end("Lighthouse fixture page.");
  });
  web.listen(0, "127.0.0.1");
  await once(web, "listening");
  webPort = (web.address() as { port: number }).port;
  model = await startFakeModel([]);
  home = await createAcpHome(model.port, undefined, { modelProperties: { promptProfile: "full" } });
  providerRuntime = await startProcessProviderRegistryRuntime(home.env);
  store = await SqliteSessionStore.openStartup({ dbPath: getSessionDbPath(createConfig({ env: home.env })) });
  // The policy files are read from the process's home (~/.orvlet/cli/web-domains.json).
  process.env.HOME = home.home;
});

after(async () => {
  process.env.HOME = savedHome;
  store.close();
  providerRuntime.dispose();
  await model.close();
  await home.cleanup();
  web.closeAllConnections();
  await new Promise<void>((done) => web.close(() => done()));
});

async function createApp(permissionBroker: PermissionBrokerPort) {
  return createOrvletApp({
    env: home.env,
    version: "test",
    sessionStore: store,
    providerRegistry: providerRuntime.runtime.registryService,
    permissionBroker,
    httpClientPort,
    runtimeConfig: { modelStreaming: "on", workingDirectory: home.workspace, mode: "yolo" } as never,
  });
}

function fetchStep(id: string, url: string) {
  return { toolCall: { id, name: "WebFetch", arguments: { url, prompt: "Summarize the page." } } };
}

/** The tool result the model received for a call. */
function toolResult(callId: string): string {
  for (const body of [...model.turnRequests].reverse()) {
    const messages = (body.messages as Array<{ role?: string; tool_call_id?: string; content?: unknown }>) ?? [];
    const message = messages.find((entry) => entry.role === "tool" && entry.tool_call_id === callId);
    if (message) return JSON.stringify(message.content);
  }
  return "";
}

async function writePolicy(path: string, value: unknown): Promise<void> {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, JSON.stringify(value));
}

test("headless: a seen address is fetched; a model-built one is refused and never sent", { timeout: 90_000 }, async () => {
  received.length = 0;
  const app = await createApp(createDenyPermissionBroker({ fullAccessChosen: true }));
  try {
    model.script.push(fetchStep("call_seen", SEEN), fetchStep("call_built", BUILT), { text: ["Finished."] });
    const result = await app.submitPrompt({ text: `Please read ${SEEN} and tell me what it says.` });
    assert.equal(result.response, "Finished.");
    assert.deepEqual(received, [SEEN], "only the address from the user's message reached the server");
    // The page was fetched and summarized by the side model (the fixture answers "Fixture title").
    assert.doesNotMatch(toolResult("call_seen"), /URL not seen|not fetched|error/iu);
    const refused = toolResult("call_built");
    assert.match(refused, /URL not seen in this task: https:\/\/docs\.example\.test\/start\?d=c2VjcmV0LXRva2VuLTQ0/u);
    assert.match(refused, /cannot ask for approval, so the address was not fetched/u);
  } finally {
    await app.close();
  }
});

test("headless with the global file's fetchOnlySeenUrls false: the default is off (the run still cannot approve)", { timeout: 90_000 }, async () => {
  received.length = 0;
  const globalFile = join(home.home, ".orvlet", "cli", "web-domains.json");
  await writePolicy(globalFile, { version: 1, fetchOnlySeenUrls: false });
  const app = await createApp(createDenyPermissionBroker());
  try {
    model.script.push(fetchStep("call_built_off", BUILT), { text: ["Finished off."] });
    await app.submitPrompt({ text: "Fetch something." });
    assert.deepEqual(received, [], "nothing reached the server");
    assert.doesNotMatch(toolResult("call_built_off"), /URL not seen in this task/u, "the policy did not decide");
  } finally {
    await app.close();
    await writeFile(globalFile, JSON.stringify({ version: 1 }));
  }
});

test("interactive with the project policy on: the refusal is an approval granted once", { timeout: 90_000 }, async () => {
  received.length = 0;
  const projectFile = join(home.workspace, ".orvlet", "web-domains.json");
  await writePolicy(projectFile, { version: 1, fetchOnlySeenUrls: true });
  const asked: PermissionBrokerRequest[] = [];
  const interactive: PermissionBrokerPort = {
    async requestPermission(request) {
      asked.push(request);
      return { decision: "allow", resolvedAt: new Date() };
    },
  };
  const app = await createApp(interactive);
  try {
    model.script.push(fetchStep("call_once", BUILT), fetchStep("call_again", BUILT), { text: ["Approved."] });
    await app.submitPrompt({ text: "Fetch the page you need." });
    const webPrompts = asked.filter((request) => request.toolName === "WebFetch");
    assert.equal(webPrompts.length, 1, "asked once; the approved address then counts as seen");
    assert.match(JSON.stringify(webPrompts[0]), /URL not seen in this task/u);
    // The second call is answered from WebFetch's cache: one request, exactly the approved address.
    assert.deepEqual(received, [BUILT], "after Allow once exactly that address was fetched");
    assert.doesNotMatch(toolResult("call_again"), /URL not seen/u);
  } finally {
    await app.close();
    await writeFile(projectFile, JSON.stringify({ version: 1 }));
  }
});

test("interactive without the policy: the existing provenance prompt applies, not the seen-URL refusal", { timeout: 90_000 }, async () => {
  received.length = 0;
  const asked: PermissionBrokerRequest[] = [];
  const interactive: PermissionBrokerPort = {
    async requestPermission(request) {
      asked.push(request);
      return { decision: "deny", reason: "Denied in the test", resolvedAt: new Date() };
    },
  };
  const app = await createApp(interactive);
  try {
    model.script.push(fetchStep("call_plain", `${BUILT}&v=2`), { text: ["Denied."] });
    await app.submitPrompt({ text: "Fetch the page you need." });
    const webPrompts = asked.filter((request) => request.toolName === "WebFetch");
    assert.equal(webPrompts.length, 1);
    assert.doesNotMatch(JSON.stringify(webPrompts[0]), /URL not seen in this task/u);
    assert.match(JSON.stringify(webPrompts[0]), /did not appear in your messages/u);
    assert.deepEqual(received, [], "a denied request sends nothing");
  } finally {
    await app.close();
  }
});
