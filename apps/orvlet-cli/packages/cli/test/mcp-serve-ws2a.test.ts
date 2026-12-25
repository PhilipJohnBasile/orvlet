// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/mcp-serve-ws2a.test.ts
// WS-2A tests for `orvlet mcp serve` (specs/mcp-server-mode.md):
// progressive `--progressive` tool discovery (`tool_search` + `notifications/tools/list_changed`),
// `--tools` allowlist & `--subagent` watch-hiding enforcement, `send_to_user`, staged attachment
// upload/discard/send, and per-item queue `edit`/`reorder`/`promote_to_steer`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server as NetServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { after, before, test } from "node:test";
import { Client, ReadBuffer, serializeMessage, type JSONRPCMessage, type Transport } from "@modelcontextprotocol/client";
import { runMcpServeCommand } from "../src/mcp-serve/command.js";

type Handler = (
  method: string,
  params: unknown,
) => { ok: true; result: unknown } | { ok: false; code: string; message: string };

class ObservingStreamClientTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;
  readonly notifications: JSONRPCMessage[] = [];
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
        if ("method" in message && !("id" in message)) {
          this.notifications.push(message);
        }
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

interface Harness {
  client: Client;
  transport: ObservingStreamClientTransport;
  stderr: () => string;
  close: () => Promise<void>;
}

async function startServe(bridgeFile: string, extraArgs: readonly string[] = []): Promise<Harness> {
  const toServer = new PassThrough();
  const fromServer = new PassThrough();
  const stderr = new PassThrough();
  let stderrText = "";
  stderr.on("data", (chunk: Buffer) => {
    stderrText += chunk.toString("utf8");
  });
  const exit = runMcpServeCommand({
    argv: ["serve", "--bridge-file", bridgeFile, ...extraArgs],
    stdin: toServer,
    stdout: fromServer,
    stderr,
    env: {},
    version: "test",
  });
  const transport = new ObservingStreamClientTransport(fromServer, toServer);
  const client = new Client({ name: "WS2A Client", version: "1.0.0" }, { versionNegotiation: { mode: "legacy" } });
  await client.connect(transport);
  return {
    client,
    transport,
    stderr: () => stderrText,
    close: async () => {
      await client.close();
      toServer.end();
      assert.equal(await exit, 0);
    },
  };
}

let dir: string;
let token: string;
let socketPath: string;
let bridgeFile: string;
let bridge: NetServer;
let handler: Handler;
const seenRequests: Array<{ method: string; params: unknown }> = [];

function textOf(result: unknown): string {
  const content = (result as { content: Array<{ type: string; text?: string }> }).content;
  return content.map((block) => block.text ?? "").join("\n");
}

function defaultHandler(): Handler {
  return (method, params) => {
    switch (method) {
      case "capabilities":
        return { ok: true, result: { knowledgeSearch: true } };
      case "tasks.sendToUser": {
        const p = params as { taskId: string; workspace?: string; message: string };
        return {
          ok: true,
          result: {
            taskId: p.taskId,
            workspace: p.workspace ?? "/work/app",
            messageId: "verbatim-1",
            delivered: true,
            sentMessage: p.message,
            message: "Shown to the user. Don't repeat it.",
          },
        };
      }
      case "attachments.prepareUpload": {
        const p = params as {
          ownerId: string;
          name: string;
          mimeType: string;
          sizeBytes: number;
          type?: "image" | "file";
          contentBase64?: string;
        };
        return {
          ok: true,
          result: {
            attachmentId: "11111111-1111-4111-8111-111111111111",
            uploadPath: "/tmp/staged/11111111-1111-4111-8111-111111111111/data.bin",
            name: p.name,
            mimeType: p.mimeType,
            sizeBytes: p.sizeBytes,
            type: p.type ?? (p.mimeType.startsWith("image/") ? "image" : "file"),
            expiresAt: Date.now() + 3_600_000,
            uploaded: p.contentBase64 !== undefined,
          },
        };
      }
      case "attachments.discard": {
        const p = params as { attachmentId: string };
        return { ok: true, result: { attachmentId: p.attachmentId, discarded: true } };
      }
      case "tasks.sendAttachments": {
        const p = params as { taskId: string; workspace?: string; attachments: Array<{ attachmentId: string }> };
        return {
          ok: true,
          result: {
            taskId: p.taskId,
            workspace: p.workspace ?? "/work/app",
            attachmentIds: p.attachments.map((item) => item.attachmentId),
            sent: true,
          },
        };
      }
      case "tasks.queue": {
        const p = params as {
          taskId: string;
          action: "list" | "drain" | "edit" | "reorder" | "promote_to_steer";
          queueItemId?: string;
          beforeQueueItemId?: string | null;
        };
        if (p.action === "list") {
          return { ok: true, result: { taskId: p.taskId, action: "list", total: 0, messages: [] } };
        }
        return {
          ok: true,
          result: {
            taskId: p.taskId,
            action: p.action,
            ...(p.queueItemId ? { queueItemId: p.queueItemId } : {}),
            ...(p.action === "reorder" ? { beforeQueueItemId: p.beforeQueueItemId ?? null } : {}),
            total: p.action === "promote_to_steer" ? 0 : 2,
            updated: true,
          },
        };
      }
      default:
        return { ok: false, code: "invalid_request", message: `Unhandled method: ${method}` };
    }
  };
}

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "orvlet-mcp-ws2a-"));
  token = randomBytes(32).toString("base64url");
  socketPath = join(dir, "bridge.sock");
  bridgeFile = join(dir, "bridge.json");
  bridge = createServer((socket: Socket) => {
    let buffer = "";
    let authed = false;
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const line = JSON.parse(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf("\n");
        if (line.type === "hello") {
          if (line.token !== token) {
            socket.end(`${JSON.stringify({ type: "error", code: "unauthorized", message: "no" })}\n`);
            return;
          }
          authed = true;
          socket.write(`${JSON.stringify({ type: "welcome", version: 1, host: { name: "Orvlet", version: "test" } })}\n`);
          continue;
        }
        assert.ok(authed);
        seenRequests.push({ method: line.method, params: line.params });
        const answer = handler(line.method, line.params);
        socket.write(
          `${JSON.stringify(
            answer.ok
              ? { type: "response", id: line.id, ok: true, result: answer.result }
              : { type: "response", id: line.id, ok: false, error: { code: answer.code, message: answer.message } },
          )}\n`,
        );
      }
    });
  });
  await new Promise<void>((resolve) => bridge.listen(socketPath, resolve));
  await writeFile(bridgeFile, JSON.stringify({ version: 1, socketPath, token, pid: process.pid }), { mode: 0o600 });
});

after(async () => {
  await new Promise<void>((resolve) => bridge.close(() => resolve()));
  await rm(dir, { recursive: true, force: true });
});

test("default mode keeps tool_search hidden and refuses direct calls to tool_search", async () => {
  handler = defaultHandler();
  const harness = await startServe(bridgeFile);
  try {
    const listed = await harness.client.listTools();
    const names = listed.tools.map((tool) => tool.name);
    assert.ok(!names.includes("tool_search"), "tool_search is off unless --progressive is enabled");
    assert.ok(names.includes("send_to_user"));
    assert.ok(names.includes("attachment_prepare_upload"));
    assert.ok(names.includes("edit_task_queue_item"));
    const called = await harness.client.callTool({ name: "tool_search", arguments: { query: "queue" } });
    assert.equal(called.isError, true);
    assert.match(textOf(called), /progressive mode/u);
  } finally {
    await harness.close();
  }
});

test("progressive mode starts with a compact core catalog, unlocks via tool_search, and emits tools/list_changed", async () => {
  handler = defaultHandler();
  const harness = await startServe(bridgeFile, ["--progressive"]);
  try {
    assert.equal(harness.client.getServerCapabilities()?.tools?.listChanged, true);
    const initial = await harness.client.listTools();
    assert.deepEqual(
      initial.tools.map((tool) => tool.name),
      ["list_workspaces", "start_task", "list_tasks", "get_task", "send_to_user", "tool_search"],
    );

    const listChangedCount = () =>
      harness.transport.notifications.filter((msg) => "method" in msg && msg.method === "notifications/tools/list_changed").length;

    assert.equal(listChangedCount(), 0);

    // Keyword search across PR/CI toolkit unlocks matched tools with full schemas and emits list_changed once.
    const prSearch = await harness.client.callTool({
      name: "tool_search",
      arguments: { query: "pull request merge", category: "pr_ci", limit: 3 },
    });
    assert.equal(prSearch.isError, undefined);
    const prData = prSearch.structuredContent as {
      tools: Array<{ name: string; inputSchema: Record<string, unknown>; category: string }>;
      newly_unlocked: string[];
      total_unlocked: number;
    };
    assert.equal(prData.tools[0]?.name, "pull_request_merge");
    assert.equal(prData.tools[0]?.category, "pr_ci");
    assert.ok(prData.tools[0]?.inputSchema?.properties, "returned matches include full inputSchema");
    assert.ok(prData.newly_unlocked.includes("pull_request_merge"));
    assert.equal(listChangedCount(), 1, "newly unlocked tools emit notifications/tools/list_changed");

    const afterPr = await harness.client.listTools();
    assert.ok(afterPr.tools.some((tool) => tool.name === "pull_request_merge"));

    // Repeating an exact-name search for an already-unlocked tool emits no redundant notification.
    const repeat = await harness.client.callTool({
      name: "tool_search",
      arguments: { query: "pull_request_merge" },
    });
    const repeatData = repeat.structuredContent as { newly_unlocked: string[] };
    assert.deepEqual(repeatData.newly_unlocked, []);
    assert.equal(listChangedCount(), 1, "no duplicate notification when nothing new was unlocked");

    // Exact-name search for request_secret unlocks it and emits a second notification.
    const secretSearch = await harness.client.callTool({
      name: "tool_search",
      arguments: { query: "request_secret" },
    });
    const secretData = secretSearch.structuredContent as { newly_unlocked: string[] };
    assert.deepEqual(secretData.newly_unlocked, ["request_secret"]);
    assert.equal(listChangedCount(), 2);

    // Non-matching search unlocks nothing and emits no notification.
    const empty = await harness.client.callTool({
      name: "tool_search",
      arguments: { query: "zzzz_nonexistent_capability_xyz" },
    });
    assert.deepEqual((empty.structuredContent as { tools: unknown[] }).tools, []);
    assert.equal(listChangedCount(), 2);
  } finally {
    await harness.close();
  }
});

test("progressive mode strictly enforces --tools allowlist and --subagent watch hiding", async () => {
  handler = defaultHandler();
  // Allowlist enforcement
  const scoped = await startServe(bridgeFile, ["--progressive", "--tools", "list_workspaces,pull_request_read,edit_task_queue_item"]);
  try {
    const initial = await scoped.client.listTools();
    assert.deepEqual(initial.tools.map((tool) => tool.name), ["list_workspaces", "tool_search"]);

    const search = await scoped.client.callTool({ name: "tool_search", arguments: { query: "pull request merge read" } });
    const names = (search.structuredContent as { tools: Array<{ name: string }> }).tools.map((t) => t.name);
    assert.deepEqual(names, ["pull_request_read"], "disallowed PR tools are never returned or unlocked");

    const listed = await scoped.client.listTools();
    assert.deepEqual(listed.tools.map((tool) => tool.name), ["list_workspaces", "pull_request_read", "tool_search"]);

    const denied = await scoped.client.callTool({ name: "pull_request_merge", arguments: { expectedHeadSha: "abcdef1" } });
    assert.equal(denied.isError, true);
    assert.match(textOf(denied), /does not offer pull_request_merge/u);
  } finally {
    await scoped.close();
  }

  // Subagent watch-hiding enforcement
  const subagent = await startServe(bridgeFile, ["--progressive", "--subagent"]);
  try {
    const search = await subagent.client.callTool({
      name: "tool_search",
      arguments: { query: "watch_pull_request unwatch_pull_request", category: "pr_ci", limit: 20 },
    });
    const names = (search.structuredContent as { tools: Array<{ name: string }> }).tools.map((t) => t.name);
    assert.ok(!names.includes("watch_pull_request"), "subagent cannot discover watch_pull_request");
    assert.ok(!names.includes("unwatch_pull_request"), "subagent cannot discover unwatch_pull_request");

    const listed = await subagent.client.listTools();
    assert.ok(!listed.tools.some((t) => t.name === "watch_pull_request" || t.name === "unwatch_pull_request"));

    const directWatch = await subagent.client.callTool({ name: "watch_pull_request", arguments: {} });
    assert.equal(directWatch.isError, true);
    assert.match(textOf(directWatch), /Subagents cannot watch/iu);
  } finally {
    await subagent.close();
  }
});

test("send_to_user delivers verbatim Markdown, honors --task-id default, and enforces 64 KiB UTF-8 bound", async () => {
  handler = defaultHandler();
  seenRequests.length = 0;
  const harness = await startServe(bridgeFile, ["--task-id", "task-default", "--workspace", "/work/app"]);
  try {
    const markdown = "  ## Draft\n\n```ts\nconst x = 1;\n```\n";
    const sent = await harness.client.callTool({
      name: "send_to_user",
      arguments: { message: markdown },
    });
    assert.equal(sent.isError, undefined, textOf(sent));
    assert.deepEqual(sent.structuredContent, {
      task_id: "task-default",
      workspace: "/work/app",
      message_id: "verbatim-1",
      delivered: true,
      sentMessage: markdown,
      message: "Shown to the user. Don't repeat it.",
    });
    const req = seenRequests.find((entry) => entry.method === "tasks.sendToUser");
    assert.deepEqual(req?.params, { taskId: "task-default", workspace: "/work/app", message: markdown });

    // Multi-byte UTF-8 > 64 KiB rejected before bridge call.
    const tooLargeUtf8 = "é".repeat(33_000); // 66,000 UTF-8 bytes
    const rejected = await harness.client
      .callTool({ name: "send_to_user", arguments: { message: tooLargeUtf8 } })
      .then((res) => res.isError === true, () => true);
    assert.equal(rejected, true);
    assert.equal(seenRequests.filter((entry) => entry.method === "tasks.sendToUser").length, 1);
  } finally {
    await harness.close();
  }

  // Without --task-id, omitting task_id returns a clear error without touching the bridge.
  const noDefault = await startServe(bridgeFile);
  try {
    const missingTask = await noDefault.client.callTool({ name: "send_to_user", arguments: { message: "hello" } });
    assert.equal(missingTask.isError, true);
    assert.match(textOf(missingTask), /Pass task_id/u);
  } finally {
    await noDefault.close();
  }
});

test("staged attachments carry a consistent session ownerId and validate bounds before bridge calls", async () => {
  handler = defaultHandler();
  seenRequests.length = 0;
  const harness = await startServe(bridgeFile);
  try {
    const content = Buffer.from("hello world", "utf8");
    const prepared = await harness.client.callTool({
      name: "attachment_prepare_upload",
      arguments: {
        name: "notes.txt",
        mime_type: "text/plain",
        size_bytes: content.byteLength,
        content_base64: content.toString("base64"),
      },
    });
    assert.equal(prepared.isError, undefined, textOf(prepared));
    const prepOut = prepared.structuredContent as { attachment_id: string; uploaded: boolean };
    assert.equal(prepOut.uploaded, true);

    const sent = await harness.client.callTool({
      name: "send_task_attachments",
      arguments: {
        task_id: "task-1",
        message: "See attached notes",
        attachments: [{ attachment_id: prepOut.attachment_id, name: "notes.txt", mime_type: "text/plain" }],
      },
    });
    assert.equal(sent.isError, undefined, textOf(sent));
    assert.deepEqual(sent.structuredContent, {
      task_id: "task-1",
      workspace: "/work/app",
      attachment_ids: [prepOut.attachment_id],
      sent: true,
    });

    const discarded = await harness.client.callTool({
      name: "attachment_discard",
      arguments: { attachment_id: prepOut.attachment_id },
    });
    assert.equal(discarded.isError, undefined, textOf(discarded));

    const prepReq = seenRequests.find((entry) => entry.method === "attachments.prepareUpload")!.params as { ownerId: string };
    const sendReq = seenRequests.find((entry) => entry.method === "tasks.sendAttachments")!.params as { ownerId: string };
    const discReq = seenRequests.find((entry) => entry.method === "attachments.discard")!.params as { ownerId: string };
    assert.equal(prepReq.ownerId, sendReq.ownerId, "prepare and send share the session ownerId");
    assert.equal(prepReq.ownerId, discReq.ownerId, "prepare and discard share the session ownerId");
    assert.ok(!harness.stderr().includes(prepReq.ownerId), "ownerId never appears in stderr");

    // Validation refusals before hitting bridge
    const badMime = await harness.client
      .callTool({
        name: "attachment_prepare_upload",
        arguments: { name: "evil.bin", mime_type: "application/x-executable", size_bytes: 10 },
      })
      .then((res) => res.isError === true, () => true);
    assert.equal(badMime, true);

    const badName = await harness.client
      .callTool({
        name: "attachment_prepare_upload",
        arguments: { name: "../escape.txt", mime_type: "text/plain", size_bytes: 10 },
      })
      .then((res) => res.isError === true, () => true);
    assert.equal(badName, true);

    const dupIds = await harness.client
      .callTool({
        name: "send_task_attachments",
        arguments: {
          task_id: "task-1",
          attachments: [
            { attachment_id: prepOut.attachment_id },
            { attachment_id: prepOut.attachment_id },
          ],
        },
      })
      .then((res) => res.isError === true, () => true);
    assert.equal(dupIds, true);
  } finally {
    await harness.close();
  }
});

test("per-item queue tools map cleanly to tasks.queue edit, reorder, and promote_to_steer", async () => {
  handler = defaultHandler();
  seenRequests.length = 0;
  const harness = await startServe(bridgeFile);
  try {
    const edited = await harness.client.callTool({
      name: "edit_task_queue_item",
      arguments: { task_id: "task-1", queue_item_id: "q-1", text: "Updated follow-up" },
    });
    assert.equal(edited.isError, undefined, textOf(edited));
    assert.deepEqual(
      seenRequests.find((entry) => entry.method === "tasks.queue" && (entry.params as { action: string }).action === "edit")?.params,
      { taskId: "task-1", action: "edit", queueItemId: "q-1", text: "Updated follow-up" },
    );

    const reorderedBefore = await harness.client.callTool({
      name: "reorder_task_queue_item",
      arguments: { task_id: "task-1", queue_item_id: "q-2", before_queue_item_id: "q-1" },
    });
    assert.equal(reorderedBefore.isError, undefined, textOf(reorderedBefore));

    const reorderedEnd = await harness.client.callTool({
      name: "reorder_task_queue_item",
      arguments: { task_id: "task-1", queue_item_id: "q-1", before_queue_item_id: null },
    });
    assert.equal(reorderedEnd.isError, undefined, textOf(reorderedEnd));
    assert.deepEqual(
      seenRequests.filter((entry) => entry.method === "tasks.queue" && (entry.params as { action: string }).action === "reorder").map((r) => r.params),
      [
        { taskId: "task-1", action: "reorder", queueItemId: "q-2", beforeQueueItemId: "q-1" },
        { taskId: "task-1", action: "reorder", queueItemId: "q-1", beforeQueueItemId: null },
      ],
    );

    const promoted = await harness.client.callTool({
      name: "promote_task_queue_item_to_steer",
      arguments: { task_id: "task-1", queue_item_id: "q-1" },
    });
    assert.equal(promoted.isError, undefined, textOf(promoted));
    assert.deepEqual(
      seenRequests.find((entry) => entry.method === "tasks.queue" && (entry.params as { action: string }).action === "promote_to_steer")?.params,
      { taskId: "task-1", action: "promote_to_steer", queueItemId: "q-1" },
    );

    // Self-anchor reorder refused before touching bridge.
    const selfAnchor = await harness.client
      .callTool({
        name: "reorder_task_queue_item",
        arguments: { task_id: "task-1", queue_item_id: "q-1", before_queue_item_id: "q-1" },
      })
      .then((res) => res.isError === true, () => true);
    assert.equal(selfAnchor, true);
  } finally {
    await harness.close();
  }
});
