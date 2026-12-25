// Run with: pnpm exec tsx --test tests/mcp-bridge-pr-ci.test.ts
// End-to-end tests for WS-1A (`orvlet mcp serve` + Main `McpBridgeController` over a real Unix
// socket): verifies schema validation, mandatory user confirmation gates on all mutating PR,
// review, CI rerun, merge/stack-merge, and watch calls, read-only pass-through, and subagent
// PR-watch refusal at both the MCP server and Main bridge layers (specs/agent-pr-ci-mcp-tools.md).
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test, { type TestContext } from "node:test";
import { Client, ReadBuffer, serializeMessage, type JSONRPCMessage, type Transport } from "@modelcontextprotocol/client";
import { runMcpServeCommand } from "../apps/orvlet-cli/packages/cli/src/mcp-serve/command.ts";
import { McpBridgeController } from "../packages/desktop/src/main/mcpBridge/mcpBridgeController.ts";
import type { McpBridgePrCiApproval } from "../packages/desktop/src/main/mcpBridge/mcpBridgePrCi.ts";
import { resolveMcpBridgePaths } from "../packages/desktop/src/main/mcpBridge/mcpBridgeFiles.ts";
import { McpBridgeRelay } from "../packages/desktop/src/main/mcpBridge/mcpBridgeRelay.ts";
import { callMcpBridge, McpBridgeClientError } from "../packages/shared/src/mcp-bridge-client.ts";
import { PR_CI_SUBAGENT_WATCH_REFUSAL } from "../packages/shared/src/pr-ci-mcp.ts";
import type { McpBridgeWindowRequest } from "../packages/shared/src/mcp-bridge.ts";

const WORKSPACE = "/work/widgets";
const SHA = "abcdef1234567890abcdef1234567890abcdef12";

class StreamClientTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;
  private readonly buffer = new ReadBuffer();
  constructor(
    private readonly input: PassThrough,
    private readonly output: PassThrough,
  ) {}
  async start(): Promise<void> {
    this.input.on("data", (chunk: Buffer) => {
      this.buffer.append(chunk);
      for (;;) {
        const message = this.buffer.readMessage();
        if (!message) break;
        this.onmessage?.(message);
      }
    });
  }
  async send(message: JSONRPCMessage): Promise<void> {
    this.output.write(serializeMessage(message));
  }
  async close(): Promise<void> {
    this.output.end();
    this.onclose?.();
  }
}

async function startServe(bridgeFile: string, extraArgs: readonly string[] = [], env: NodeJS.ProcessEnv = {}) {
  const toServer = new PassThrough();
  const fromServer = new PassThrough();
  const stderr = new PassThrough();
  const exit = runMcpServeCommand({
    argv: ["serve", "--bridge-file", bridgeFile, ...extraArgs],
    stdin: toServer,
    stdout: fromServer,
    stderr,
    env,
    version: "test",
  });
  const client = new Client({ name: "Test Agent", version: "1.0.0" }, { versionNegotiation: { mode: "legacy" } });
  await client.connect(new StreamClientTransport(fromServer, toServer));
  return {
    client,
    close: async () => {
      await client.close();
      toServer.end();
      assert.equal(await exit, 0);
    },
  };
}

function textOf(result: unknown): string {
  const content = (result as { content: Array<{ type: string; text?: string }> }).content;
  return content.map((block) => block.text ?? "").join("\n");
}

async function setupBridge(
  t: TestContext,
  options: {
    confirmPrCi?: ((request: McpBridgePrCiApproval) => Promise<boolean>) | null;
  } = {},
) {
  const base = await mkdtemp(join(tmpdir(), "orvlet-pr-ci-e2e-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const paths = resolveMcpBridgePaths(join(base, "userData"), tmpdir());
  const asked: McpBridgeWindowRequest[] = [];
  const sheets: McpBridgePrCiApproval[] = [];

  // eslint-disable-next-line prefer-const -- assigned after relay construction
  let relay: McpBridgeRelay;
  relay = new McpBridgeRelay({
    windowOrder: () => [1],
    send: (windowId, request) => {
      asked.push(request);
      setImmediate(() => {
        const resolve = (result: unknown) => relay.resolve(windowId, { requestId: request.requestId, ok: true, result });
        const identity = { host: "github.com", repository: "acme/widgets", number: 7, url: "https://github.com/acme/widgets/pull/7" };
        switch (request.method) {
          case "capabilities":
            resolve({ knowledgeSearch: false });
            return;
          case "workspaces.list":
            resolve({ workspaces: [{ name: "widgets", workspace: WORKSPACE, remote: false, noProject: false }] });
            return;
          case "tasks.list":
            resolve({
              tasks: [
                { taskId: "task-1", title: "Ship feature", project: "widgets", workspace: WORKSPACE, remote: false, status: "running", since: 1 },
              ],
            });
            return;
          case "pr.read":
            resolve({
              ...identity,
              title: "Add feature",
              state: "open",
              isDraft: false,
              author: "alice",
              headBranch: "feat/x",
              baseBranch: "main",
              headSha: SHA,
              mergeability: "MERGEABLE",
              mergeStateStatus: "CLEAN",
              reviewDecision: "APPROVED",
              checks: { passed: 2, pending: 0, failed: [] },
              unresolvedThreads: 0,
            });
            return;
          case "pr.list":
            resolve({ pullRequests: [], truncated: false, nextCursor: null });
            return;
          case "pr.create":
            resolve({ ...identity, created: true, pushed: true });
            return;
          case "pr.update":
            resolve(identity);
            return;
          case "pr.respond":
            resolve({ ...identity, replied: true, resolved: true });
            return;
          case "pr.review":
            resolve({ ...identity, reviewId: 10, reviewState: "APPROVED" });
            return;
          case "pr.merge":
            resolve({ ...identity, state: "merged", headSha: SHA });
            return;
          case "ci.logs":
            resolve({ ...identity, checks: [] });
            return;
          case "ci.rerun":
            resolve({ ...identity, checks: [{ name: "CI / lint", rerun: true, detail: null }] });
            return;
          case "pr.guides.write":
            resolve({ guides: [{ ...identity, outcome: "started", detail: null }] });
            return;
          case "pr.guides.read":
            resolve({ ...identity, guide: null, run: null, currentHeadSha: SHA, stale: false, staleIds: [] });
            return;
          case "pr.link":
            resolve({ ...identity, alreadyLinked: false });
            return;
          case "pr.links.list":
            resolve({ pullRequests: [], chains: [], nextCursor: null });
            return;
          case "pr.watch":
            resolve({ ...identity, watching: true, wasWatching: false });
            return;
          case "pr.unwatch":
            resolve({ ...identity, watching: false, wasWatching: true });
            return;
          default:
            relay.resolve(windowId, {
              requestId: request.requestId,
              ok: false,
              error: { code: "invalid_request", message: `Unhandled ${request.method}` },
            });
        }
      });
      return true;
    },
    timeoutMs: 3_000,
  });

  const confirmPrCi =
    options.confirmPrCi === null
      ? undefined
      : async (_windowId: number, request: McpBridgePrCiApproval) => {
          sheets.push(request);
          return options.confirmPrCi ? await options.confirmPrCi(request) : true;
        };

  const controller = new McpBridgeController({
    storePath: join(base, "home", "mcp-bridge.json"),
    paths,
    relay,
    hostInfo: () => ({ name: "Orvlet", version: "test" }),
    logger: { info: () => undefined, warn: () => undefined },
    onStateChanged: () => undefined,
    resolveSnippet: async () => ({ error: "none" }),
    confirmStart: async () => false,
    ...(confirmPrCi ? { confirmPrCi } : {}),
  });
  await controller.initialize();
  await controller.configure({ enabled: true });
  t.after(() => controller.shutdown());
  return { bridgeFile: paths.bridgeFile, asked, sheets };
}

test("read-only PR/CI tools run without confirmation sheets while all mutating calls require user approval in Main", async (t) => {
  const { bridgeFile, asked, sheets } = await setupBridge(t);
  const serve = await startServe(bridgeFile);
  try {
    // Read-only calls produce zero confirmation sheets.
    const read = await serve.client.callTool({ name: "pull_request_read", arguments: { workspace: WORKSPACE, number: 7 } });
    assert.equal(read.isError, undefined);
    assert.equal((read.structuredContent as { headSha: string }).headSha, SHA);

    const list = await serve.client.callTool({ name: "pull_request_list", arguments: { workspace: WORKSPACE } });
    assert.equal(list.isError, undefined);

    const logs = await serve.client.callTool({ name: "ci_logs", arguments: { workspace: WORKSPACE, number: 7 } });
    assert.equal(logs.isError, undefined);

    const readGuide = await serve.client.callTool({ name: "read_pull_request_guide", arguments: { workspace: WORKSPACE, number: 7 } });
    assert.equal(readGuide.isError, undefined);

    const threadPrs = await serve.client.callTool({ name: "list_thread_pull_requests", arguments: { task_id: "task-1" } });
    assert.equal(threadPrs.isError, undefined);

    assert.equal(sheets.length, 0, "no read-only PR/CI call may show a confirmation sheet");

    // Approved mutations each produce one confirmation sheet with accurate details and reach the window.
    const mutatingCalls: Array<{ name: string; args: Record<string, unknown>; expectedMethod: string; detailMatch: RegExp }> = [
      { name: "pull_request_create", args: { workspace: WORKSPACE, title: "New PR", body: "Desc" }, expectedMethod: "pr.create", detailMatch: /New PR/u },
      { name: "pull_request_update", args: { workspace: WORKSPACE, number: 7, ready: true }, expectedMethod: "pr.update", detailMatch: /ready for review/iu },
      { name: "pull_request_respond", args: { workspace: WORKSPACE, number: 7, reviewThreadId: "PRRT_12345678", body: "Fixed", resolved: true }, expectedMethod: "pr.respond", detailMatch: /PRRT_12345678/u },
      { name: "pull_request_review", args: { workspace: WORKSPACE, number: 7, verdict: "approve", body: "Ship it" }, expectedMethod: "pr.review", detailMatch: /approve/iu },
      { name: "pull_request_merge", args: { workspace: WORKSPACE, number: 7, expectedHeadSha: SHA.slice(0, 10), stack: true, method: "squash" }, expectedMethod: "pr.merge", detailMatch: /stack merge/iu },
      { name: "ci_rerun", args: { workspace: WORKSPACE, number: 7, check: "CI / lint" }, expectedMethod: "ci.rerun", detailMatch: /CI \/ lint/u },
      { name: "watch_pull_request", args: { task_id: "task-1", number: 7 }, expectedMethod: "pr.watch", detailMatch: /Auto-merge remains off/u },
    ];

    for (const call of mutatingCalls) {
      const beforeSheets = sheets.length;
      const result = await serve.client.callTool({ name: call.name, arguments: call.args });
      assert.equal(result.isError, undefined, `${call.name} should succeed when approved`);
      assert.equal(sheets.length, beforeSheets + 1, `${call.name} must show a confirmation sheet`);
      assert.equal(sheets.at(-1)?.method, call.expectedMethod);
      assert.match(sheets.at(-1)?.detail ?? "", call.detailMatch);
      assert.ok(asked.some((req) => req.method === call.expectedMethod));
    }
  } finally {
    await serve.close();
  }
});

test("declining approval or lacking a confirmer refuses every mutating PR/CI call and never reaches the window", async (t) => {
  const declined = await setupBridge(t, { confirmPrCi: async () => false });
  const serve1 = await startServe(declined.bridgeFile);
  try {
    const merge = await serve1.client.callTool({
      name: "pull_request_merge",
      arguments: { workspace: WORKSPACE, number: 7, expectedHeadSha: SHA, method: "squash" },
    });
    assert.equal(merge.isError, true);
    assert.match(textOf(merge), /did not approve/iu);
    assert.equal(declined.asked.some((req) => req.method === "pr.merge"), false, "declined merge must never reach the window");

    const rerun = await serve1.client.callTool({
      name: "ci_rerun",
      arguments: { workspace: WORKSPACE, number: 7 },
    });
    assert.equal(rerun.isError, true);
    assert.equal(declined.asked.some((req) => req.method === "ci.rerun"), false);
  } finally {
    await serve1.close();
  }

  const unconfigured = await setupBridge(t, { confirmPrCi: null });
  const serve2 = await startServe(unconfigured.bridgeFile);
  try {
    const review = await serve2.client.callTool({
      name: "pull_request_review",
      arguments: { workspace: WORKSPACE, number: 7, verdict: "approve" },
    });
    assert.equal(review.isError, true);
    assert.match(textOf(review), /cannot ask you to approve/iu);
    assert.equal(unconfigured.asked.some((req) => req.method === "pr.review"), false);
  } finally {
    await serve2.close();
  }
});

test("MCP schema rejects invalid pull_request_merge args, short/empty expectedHeadSha, oversized guide batch, and excessive ci_logs tailLines before hitting bridge", async (t) => {
  const { bridgeFile, asked } = await setupBridge(t);
  const serve = await startServe(bridgeFile);
  try {
    const invalidCalls: Array<{ name: string; args: Record<string, unknown> }> = [
      { name: "pull_request_merge", args: { workspace: WORKSPACE, expectedHeadSha: SHA, method: "fast-forward" } },
      { name: "pull_request_merge", args: { workspace: WORKSPACE, expectedHeadSha: "abc123" } },
      { name: "pull_request_merge", args: { workspace: WORKSPACE, expectedHeadSha: "" } },
      { name: "ci_logs", args: { workspace: WORKSPACE, tailLines: 2001 } },
      { name: "write_pull_request_guides", args: { workspace: WORKSPACE, pullRequests: Array.from({ length: 21 }, (_, i) => ({ number: i + 1 })) } },
      { name: "pull_request_update", args: { workspace: WORKSPACE, number: 7 } },
      { name: "pull_request_respond", args: { workspace: WORKSPACE, number: 7, resolved: true } },
    ];
    for (const call of invalidCalls) {
      const outcome = await serve.client
        .callTool({ name: call.name, arguments: call.args })
        .then(
          (res) => ({ rejected: res.isError === true }),
          () => ({ rejected: true }),
        );
      assert.equal(outcome.rejected, true, `${call.name} with invalid args must be rejected`);
    }
    assert.equal(
      asked.some((req) => req.method.startsWith("pr.") || req.method.startsWith("ci.")),
      false,
      "schema-rejected calls must never reach any window",
    );
  } finally {
    await serve.close();
  }
});

test("subagent callers are hidden from and refused watch_pull_request and unwatch_pull_request at both MCP and Main bridge layers", async (t) => {
  const { bridgeFile, asked, sheets } = await setupBridge(t);
  const serve = await startServe(bridgeFile, ["--subagent"]);
  try {
    const listed = await serve.client.listTools();
    const names = listed.tools.map((tool) => tool.name);
    assert.equal(names.includes("watch_pull_request"), false);
    assert.equal(names.includes("unwatch_pull_request"), false);
    assert.equal(names.includes("pull_request_read"), true);

    const watchCall = await serve.client.callTool({
      name: "watch_pull_request",
      arguments: { task_id: "task-1", number: 7 },
    });
    assert.equal(watchCall.isError, true);
    assert.equal(textOf(watchCall), PR_CI_SUBAGENT_WATCH_REFUSAL);

    const unwatchCall = await serve.client.callTool({
      name: "unwatch_pull_request",
      arguments: { task_id: "task-1", number: 7 },
    });
    assert.equal(unwatchCall.isError, true);
    assert.equal(textOf(unwatchCall), PR_CI_SUBAGENT_WATCH_REFUSAL);
    assert.equal(sheets.length, 0);
    assert.equal(asked.some((req) => req.method === "pr.watch" || req.method === "pr.unwatch"), false);
  } finally {
    await serve.close();
  }

  // Defense-in-depth: direct socket call to Main with callerRole: "subagent" is also refused before any sheet.
  await assert.rejects(
    callMcpBridge(
      "pr.watch",
      { taskId: "task-1", number: 7, callerRole: "subagent" },
      { bridgeFilePath: bridgeFile, client: { name: "Subagent", version: "1.0.0" } },
    ),
    (error: unknown) =>
      error instanceof McpBridgeClientError &&
      error.code === "refused" &&
      error.message === PR_CI_SUBAGENT_WATCH_REFUSAL,
  );
  assert.equal(sheets.length, 0, "subagent refusal must never show a confirmation sheet");
});
