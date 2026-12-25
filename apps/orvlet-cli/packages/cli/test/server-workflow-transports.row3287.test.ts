// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Real loopback end-to-end acceptance tests for all 3 external durable workflow control transports
// (Row 3287, specs/server-workflows.md): authenticated loopback HTTP (/v1/workflows/*), top-level
// CLI light dispatch (`orvlet workflow ...`), and MCP JSON-RPC stdio (`orvlet mcp serve` with an
// owner-bound workflowEngine) driving one shared ServerWorkflowEngine + ServerWorkflowStore.
// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/server-workflow-transports.row3287.test.ts
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test, { type TestContext } from "node:test";
import { Client, ReadBuffer, serializeMessage, type JSONRPCMessage, type Transport } from "@modelcontextprotocol/client";
import { ServerWorkflowEngine, ServerWorkflowStore } from "@orvlet/services/server-workflows";
import { runLightCommand } from "../src/light-commands.js";
import { runMcpServeCommand } from "../src/mcp-serve/command.js";
import { isLightCommandInvocation } from "../src/mcp-serve/invocation.js";
import { ServeApi } from "../src/serve/api.js";
import { ServeAuthenticator } from "../src/serve/auth.js";
import { DevicesStore } from "../src/serve/devices-store.js";
import { createServeHttpServer } from "../src/serve/http-server.js";
import { ServeRunManager } from "../src/serve/run-manager.js";
import { runWorkflowCliCommand } from "../src/workflow-command.js";

class StdioMcpClientTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;
  private readonly buffer = new ReadBuffer();

  constructor(
    private readonly serverOut: PassThrough,
    private readonly serverIn: PassThrough,
  ) {}

  async start(): Promise<void> {
    this.serverOut.on("data", (chunk: Buffer) => {
      this.buffer.append(chunk);
      for (;;) {
        const message = this.buffer.readMessage();
        if (!message) break;
        this.onmessage?.(message);
      }
    });
  }

  async send(message: JSONRPCMessage): Promise<void> {
    this.serverIn.write(serializeMessage(message));
  }

  async close(): Promise<void> {
    this.serverIn.end();
    this.onclose?.();
  }
}

function mcpText(result: Awaited<ReturnType<Client["callTool"]>>): string {
  const first = (result.content as Array<{ type: string; text?: string }> | undefined)?.[0];
  return first?.text ?? "";
}

async function createTransportFixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-row3287-transports-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const store = new ServerWorkflowStore(join(dir, "server-workflows", "state.json"));
  let nowMs = 1_000;
  const workspacePath = join(dir, "workspace-alpha");
  const engine = new ServerWorkflowEngine(store, { workspacePath }, () => nowMs);
  const foreignEngine = new ServerWorkflowEngine(store, { workspacePath, workspaceIdentity: "remote:ssh:foreign:/alpha" }, () => nowMs);

  const devices = new DevicesStore(join(dir, "serve-state"));
  const ownerToken = await devices.ensureOwnerToken();
  await devices.signingKey();
  const viewer = await devices.add("viewer-device", "view");
  const auth = new ServeAuthenticator(devices);
  const runs = new ServeRunManager({ env: { ...process.env, HOME: dir }, workspaces: [workspacePath], maxRuns: 2, version: "test" });
  const sidecars = { list: () => [], logs: () => [], restart: async () => {} };
  const api = new ServeApi({
    auth,
    runs,
    sidecars,
    env: { ...process.env, HOME: dir },
    workspaces: [workspacePath],
    version: "test",
    workflowEngine: engine,
  });

  let listenPort = 0;
  const httpServer = createServeHttpServer({ api, auth, port: () => listenPort });
  await new Promise<void>((resolveListen, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(0, "127.0.0.1", () => {
      httpServer.off("error", reject);
      listenPort = (httpServer.address() as AddressInfo).port;
      resolveListen();
    });
  });
  t.after(async () => {
    httpServer.closeAllConnections();
    await new Promise<void>((done) => httpServer.close(() => done()));
  });

  const baseUrl = `http://127.0.0.1:${listenPort}`;
  const httpJson = async (method: string, path: string, opts: { token?: string; body?: unknown; origin?: string } = {}) => {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
        ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
        ...(opts.origin ? { origin: opts.origin } : {}),
      },
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
    });
    const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    return { status: res.status, json };
  };

  const runCli = async (argv: string[], envOverrides: NodeJS.ProcessEnv = {}) => {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let out = "";
    let err = "";
    stdout.on("data", (c: Buffer) => (out += c.toString("utf8")));
    stderr.on("data", (c: Buffer) => (err += c.toString("utf8")));
    const code = await runLightCommand({
      argv: ["workflow", ...argv],
      stdin: new PassThrough(),
      stdout,
      stderr,
      env: { ...process.env, HOME: dir, ORVLET_SERVE_URL: baseUrl, ORVLET_SERVE_TOKEN: ownerToken, ...envOverrides },
      cwd: () => dir,
      version: "test",
    });
    return { code, stdout: out, stderr: err };
  };

  const connectMcp = async (boundEngine?: ServerWorkflowEngine) => {
    const serverIn = new PassThrough();
    const serverOut = new PassThrough();
    const serverErr = new PassThrough();
    const serveDone = runMcpServeCommand({
      argv: ["serve", "--bridge-file", join(dir, "missing-bridge.json")],
      stdin: serverIn,
      stdout: serverOut,
      stderr: serverErr,
      env: { ...process.env, HOME: dir },
      version: "test",
      ...(boundEngine ? { workflowEngine: boundEngine } : {}),
    });
    const client = new Client({ name: "row3287-acceptance", version: "1.0.0" });
    await client.connect(new StdioMcpClientTransport(serverOut, serverIn));
    t.after(async () => {
      await client.close().catch(() => undefined);
      serverIn.end();
      await serveDone;
    });
    return client;
  };

  return {
    dir,
    workspacePath,
    engine,
    foreignEngine,
    ownerToken,
    viewerToken: viewer.token,
    baseUrl,
    setNow: (ms: number) => { nowMs = ms; },
    httpJson,
    runCli,
    connectMcp,
  };
}

test("#3287 HTTP, CLI, and MCP stdio transports control the same live durable workflow engine", async (t) => {
  const fx = await createTransportFixture(t);
  assert.equal(isLightCommandInvocation(["workflow", "list"]), true);

  await fx.engine.register({
    workspaceKey: fx.engine.workspace,
    id: "deploy",
    version: 1,
    triggers: [{ kind: "webhook", perMinute: 2 }],
  });
  await fx.engine.activateWebhook("deploy", true, 1);
  await fx.foreignEngine.register({
    workspaceKey: fx.foreignEngine.workspace,
    id: "deploy",
    version: 1,
    triggers: [],
  });
  const foreignRun = await fx.foreignEngine.start("deploy", "foreign-key");

  // 1. OpenAPI advertises workflow routes; HTTP enforces auth, role, and Origin guards.
  const spec = await fx.httpJson("GET", "/v1/openapi.json");
  assert.equal(spec.status, 200);
  assert.ok("/v1/workflows/runs" in (spec.json.paths as Record<string, unknown>));

  assert.equal((await fx.httpJson("GET", "/v1/workflows/runs")).status, 401);
  assert.equal(
    (await fx.httpJson("GET", "/v1/workflows/runs", { token: fx.ownerToken, origin: "https://evil.example" })).status,
    403,
  );
  assert.equal(
    (await fx.httpJson("POST", "/v1/workflows/runs", {
      token: fx.viewerToken,
      body: { workflow: "deploy", idempotencyKey: "viewer-denied" },
    })).status,
    403,
  );
  assert.equal(
    (await fx.httpJson("PUT", "/v1/workflows/kv/release/tag", { token: fx.viewerToken, body: { value: "v1" } })).status,
    403,
  );
  assert.equal(
    (await fx.httpJson("GET", `/v1/workflows/runs/${foreignRun.id}`, { token: fx.ownerToken })).status,
    404,
  );

  // 2. Start via authenticated loopback HTTP, then inspect from CLI and MCP stdio.
  const startedHttp = await fx.httpJson("POST", "/v1/workflows/runs", {
    token: fx.ownerToken,
    body: { workflow: "deploy", idempotencyKey: "release-42" },
  });
  assert.equal(startedHttp.status, 201);
  const runId = (startedHttp.json.run as { id: string }).id;
  assert.ok(runId);

  // Idempotent duplicate start via CLI returns the exact same run ID.
  const tokenFile = join(fx.dir, "token.txt");
  await writeFile(tokenFile, `${fx.ownerToken}\n`, "utf8");
  const cliDup = await fx.runCli(
    ["start", JSON.stringify({ workflow: "deploy", idempotencyKey: "release-42" }), "--url", fx.baseUrl, "--token-file", tokenFile],
    { ORVLET_SERVE_TOKEN: "", ORVLET_SERVE_URL: "" },
  );
  assert.equal(cliDup.code, 0, cliDup.stderr);
  assert.equal(JSON.parse(cliDup.stdout).id, runId);

  // CLI refuses non-loopback URLs and never reveals foreign workspace runs.
  const cliNonLoopback = await fx.runCli(["list", "--url", "https://remote.example:4747"]);
  assert.equal(cliNonLoopback.code, 1);
  assert.match(cliNonLoopback.stderr, /loopback/u);
  const cliForeign = await fx.runCli(["show", JSON.stringify({ id: foreignRun.id })]);
  assert.equal(cliForeign.code, 0);
  assert.equal(JSON.parse(cliForeign.stdout), null);

  // 3. Connect MCP over real stdio JSON-RPC pipes: unbound server offers 0 workflow_* tools; bound offers all 9.
  const unboundMcp = await fx.connectMcp();
  assert.deepEqual(
    (await unboundMcp.listTools()).tools.map((tool) => tool.name).filter((n) => n.startsWith("workflow_")),
    [],
  );

  const mcp = await fx.connectMcp(fx.engine);
  assert.deepEqual(
    (await mcp.listTools()).tools.map((tool) => tool.name).filter((n) => n.startsWith("workflow_")),
    [
      "workflow_start", "workflow_list", "workflow_show", "workflow_signal", "workflow_resume",
      "workflow_cancel", "workflow_questions", "workflow_hooks", "workflow_store",
    ],
  );
  const mcpRuns = JSON.parse(mcpText(await mcp.callTool({ name: "workflow_list", arguments: {} }))) as Array<{ id: string }>;
  assert.deepEqual(mcpRuns.map((r) => r.id), [runId]);
  const mcpHooks = JSON.parse(mcpText(await mcp.callTool({ name: "workflow_hooks", arguments: {} }))) as Array<{ workflow: string }>;
  assert.equal(mcpHooks.length, 1);
  assert.equal(mcpHooks[0]!.workflow, "deploy");

  // 4. Durable sleep + premature HTTP resume conflict (409) + due resume via MCP stdio.
  await fx.engine.sleepUntil(runId, 5_000);
  const earlyResume = await fx.httpJson("POST", `/v1/workflows/runs/${runId}/resume`, { token: fx.ownerToken, body: {} });
  assert.equal(earlyResume.status, 409);
  fx.setNow(5_000);
  const resumedMcp = JSON.parse(mcpText(await mcp.callTool({ name: "workflow_resume", arguments: { id: runId } })));
  assert.equal(resumedMcp.status, "running");

  // 5. Durable signal delivery via HTTP -> verified by CLI show.
  await fx.engine.waitForSignal(runId, "ci-green");
  const sigHttp = await fx.httpJson("POST", "/v1/workflows/signals", {
    token: fx.ownerToken,
    body: { channel: "ci-green", signalKey: "build-9", payload: { passed: true, sha: "abc123" } },
  });
  assert.equal(sigHttp.status, 200);
  const afterSigCli = await fx.runCli(["show", JSON.stringify({ id: runId })]);
  assert.equal(afterSigCli.code, 0);
  assert.deepEqual(JSON.parse(afterSigCli.stdout).result, { passed: true, sha: "abc123" });

  // 6. Durable human question: list via HTTP, reject stale answer (409), answer via MCP stdio, verify via HTTP.
  const asked = await fx.engine.askQuestion(runId, "Ship release-42?");
  const pendingHttp = await fx.httpJson("GET", "/v1/workflows/questions", { token: fx.viewerToken });
  assert.equal(pendingHttp.status, 200);
  assert.equal((pendingHttp.json.questions as Array<{ questionId: string }>)[0]!.questionId, asked.questionId);
  const staleHttp = await fx.httpJson("POST", `/v1/workflows/runs/${runId}/questions/stale-id/answer`, {
    token: fx.ownerToken,
    body: { answer: "no" },
  });
  assert.equal(staleHttp.status, 409);
  const answeredMcp = JSON.parse(
    mcpText(await mcp.callTool({ name: "workflow_questions", arguments: { id: runId, questionId: asked.questionId, answer: { approved: true } } })),
  );
  assert.equal(answeredMcp.status, "running");
  assert.deepEqual(answeredMcp.result, { approved: true });

  // 7. Workspace-scoped KV across all 3 transports: set via HTTP, read via CLI & MCP, delete via CLI, verify via HTTP.
  const kvSetHttp = await fx.httpJson("PUT", "/v1/workflows/kv/deploy/stage", {
    token: fx.ownerToken,
    body: { value: { env: "prod", canaryPct: 25 } },
  });
  assert.equal(kvSetHttp.status, 200);
  const kvCliGet = await fx.runCli(["store", JSON.stringify({ op: "get", namespace: "deploy", name: "stage" })]);
  assert.equal(kvCliGet.code, 0);
  assert.deepEqual(JSON.parse(kvCliGet.stdout), { env: "prod", canaryPct: 25 });
  const kvMcpList = JSON.parse(mcpText(await mcp.callTool({ name: "workflow_store", arguments: { op: "list", namespace: "deploy" } })));
  assert.equal(kvMcpList.length, 1);
  assert.equal(kvMcpList[0].name, "stage");
  assert.equal((await fx.runCli(["store", JSON.stringify({ op: "delete", namespace: "deploy", name: "stage" })])).code, 0);
  const kvGetAfterDelete = await fx.httpJson("GET", "/v1/workflows/kv/deploy/stage", { token: fx.viewerToken });
  assert.equal(kvGetAfterDelete.status, 200);
  assert.equal(kvGetAfterDelete.json.found, false);

  // 8. Cancel via CLI -> verified across HTTP and direct bound CLI adapter.
  const cancelCli = await fx.runCli(["cancel", JSON.stringify({ id: runId })]);
  assert.equal(cancelCli.code, 0);
  assert.equal(JSON.parse(cancelCli.stdout).status, "cancelled");
  const showHttp = await fx.httpJson("GET", `/v1/workflows/runs/${runId}`, { token: fx.viewerToken });
  assert.equal(showHttp.status, 200);
  assert.equal((showHttp.json.run as { status: string }).status, "cancelled");

  // Direct bound-engine CLI adapter still reads the exact same persisted state.
  const boundOut = new PassThrough();
  const boundErr = new PassThrough();
  let boundText = "";
  boundOut.on("data", (c: Buffer) => (boundText += c.toString("utf8")));
  assert.equal(await runWorkflowCliCommand({ engine: fx.engine, argv: ["show", JSON.stringify({ id: runId })], stdout: boundOut, stderr: boundErr }), 0);
  assert.equal(JSON.parse(boundText).status, "cancelled");
});
