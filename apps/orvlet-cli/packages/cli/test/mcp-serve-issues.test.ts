// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/mcp-serve-issues.test.ts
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

type Handler = (method: string, params: unknown) => { ok: true; result: unknown } | { ok: false; code: string; message: string };

class StreamClientTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;
  private readonly buffer = new ReadBuffer();
  constructor(private readonly input: PassThrough, private readonly output: PassThrough) {}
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

let dir: string;
let token: string;
let socketPath: string;
let bridgeFile: string;
let bridge: NetServer;
let handler: Handler;
const seen: Array<{ method: string; params: unknown }> = [];

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "orvlet-mcp-issues-"));
  token = randomBytes(32).toString("base64url");
  socketPath = join(dir, "bridge.sock");
  bridgeFile = join(dir, "bridge.json");
  bridge = createServer((socket: Socket) => {
    let buffer = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      let idx = buffer.indexOf("\n");
      while (idx >= 0) {
        const line = JSON.parse(buffer.slice(0, idx));
        buffer = buffer.slice(idx + 1);
        idx = buffer.indexOf("\n");
        if (line.type === "hello") {
          socket.write(`${JSON.stringify({ type: "welcome", version: 1, host: { name: "Orvlet", version: "test" } })}\n`);
          continue;
        }
        seen.push({ method: line.method, params: line.params });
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

async function withServer(run: (client: Client) => Promise<void>) {
  const toServer = new PassThrough();
  const fromServer = new PassThrough();
  const stderr = new PassThrough();
  const exit = runMcpServeCommand({
    argv: ["serve", "--bridge-file", bridgeFile],
    stdin: toServer,
    stdout: fromServer,
    stderr,
    env: {},
    version: "test",
  });
  const client = new Client({ name: "IssueAgent", version: "1.0.0" }, { versionNegotiation: { mode: "legacy" } });
  await client.connect(new StreamClientTransport(fromServer, toServer));
  try {
    await run(client);
  } finally {
    await client.close();
    toServer.end();
    assert.equal(await exit, 0);
  }
}

test("orvlet mcp serve exposes all 8 issue tools with pagination, read_issue contract, and viaAgent approval gating", async () => {
  seen.length = 0;
  handler = (method, params) => {
    if (method === "capabilities") return { ok: true, result: { knowledgeSearch: false } };
    if (method === "issues.list") {
      return {
        ok: true,
        result: {
          issues: [
            {
              projectId: "/proj",
              tracker: "github",
              host: "github.com",
              scope: "acme/app",
              key: "42",
              url: "https://github.com/acme/app/issues/42",
              displayKey: "#42",
              title: "Fix issue hub",
              state: { category: "open", name: "open" },
              author: "alice",
              assignees: ["bob"],
              labels: ["bug"],
              updatedAt: "2026-11-20T10:00:00Z",
              commentCount: 3,
              writable: true,
            },
          ],
          nextCursors: { "github.com acme/app": "2" },
          errors: [],
        },
      };
    }
    if (method === "issues.read") {
      return {
        ok: true,
        result: {
          projectId: "/proj",
          tracker: "github",
          host: "github.com",
          scope: "upstream/app",
          key: "99",
          url: "https://github.com/upstream/app/issues/99",
          displayKey: "#99",
          title: "Upstream issue",
          state: { category: "open", name: "open" },
          writable: false,
          capabilities: { create: true, edit: true, comment: true, labels: true, assignees: true, linkedPullRequests: true, search: true },
          states: [{ category: "open", name: "open" }, { category: "closed", name: "closed" }],
          author: "maintainer",
          assignees: [],
          labels: [],
          createdAt: "2026-11-20T01:00:00Z",
          updatedAt: "2026-11-20T02:00:00Z",
          closedAt: null,
          body: "Read-only upstream body",
          comments: [{ id: "c1", author: "bob", body: "First comment", createdAt: "2026-11-20T01:30:00Z" }],
          commentsTruncated: true,
          linkedPullRequests: [{ url: "https://github.com/upstream/app/pull/100", title: "PR", state: "open", closesIssue: true }],
        },
      };
    }
    if (method === "issues.create") {
      assert.equal((params as { viaAgent?: boolean }).viaAgent, true);
      assert.equal((params as { scope?: string }).scope, "acme/app");
      return {
        ok: true,
        result: {
          projectId: "/proj",
          tracker: "github",
          host: "github.com",
          scope: "acme/app",
          key: "43",
          displayKey: "#43",
          url: "https://github.com/acme/app/issues/43",
        },
      };
    }
    if (method === "issues.comment") {
      assert.equal((params as { viaAgent?: boolean }).viaAgent, true);
      if ((params as { url?: string }).url?.includes("upstream")) {
        return { ok: false, code: "refused", message: "The user did not approve the issue change in Orvlet." };
      }
      return { ok: true, result: { projectId: "/proj", tracker: "github", host: "github.com", scope: "acme/app", key: "42" } };
    }
    if (method === "issues.setState") {
      assert.equal((params as { viaAgent?: boolean }).viaAgent, true);
      return { ok: true, result: { projectId: "/proj", tracker: "github", host: "github.com", scope: "acme/app", key: "42" } };
    }
    if (method === "issues.link") {
      assert.equal((params as { viaAgent?: boolean }).viaAgent, true);
      return {
        ok: true,
        result: {
          projectId: "/proj",
          tracker: "github",
          host: "github.com",
          scope: "acme/app",
          key: "42",
          url: "https://github.com/acme/app/issues/42",
          alreadyLinked: false,
        },
      };
    }
    if (method === "issues.unlink") {
      assert.equal((params as { viaAgent?: boolean }).viaAgent, true);
      return {
        ok: true,
        result: {
          projectId: "/proj",
          tracker: "github",
          host: "github.com",
          scope: "acme/app",
          key: "42",
          wasLinked: true,
        },
      };
    }
    if (method === "issues.listThread") {
      return {
        ok: true,
        result: {
          issues: [
            {
              projectId: "/proj",
              tracker: "github",
              host: "github.com",
              scope: "acme/app",
              key: "42",
              url: "https://github.com/acme/app/issues/42",
              source: "agent",
              displayKey: "#42",
              title: "Fix issue hub",
            },
          ],
        },
      };
    }
    return { ok: false, code: "invalid_request", message: `Unexpected ${method}` };
  };

  await withServer(async (client) => {
    const { tools } = await client.listTools();
    const names = tools.map((tool) => tool.name);
    for (const expected of [
      "list_issues",
      "read_issue",
      "create_issue",
      "comment_on_issue",
      "set_issue_state",
      "link_issue",
      "unlink_issue",
      "list_thread_issues",
    ]) {
      assert.ok(names.includes(expected), `Expected tool ${expected}`);
    }

    // 1. list_issues with cursor pagination
    const listed = await client.callTool({
      name: "list_issues",
      arguments: { projectId: "/proj", state: "open", cursors: { "github.com acme/app": "1" } },
    });
    assert.equal(listed.isError, undefined);
    const listedBody = listed.structuredContent as { issues: unknown[]; nextCursors: Record<string, string> };
    assert.equal(listedBody.issues.length, 1);
    assert.equal(listedBody.nextCursors["github.com acme/app"], "2");

    // 2. read_issue by URL returns full contract fields
    const read = await client.callTool({
      name: "read_issue",
      arguments: { url: "https://github.com/upstream/app/issues/99" },
    });
    assert.equal(read.isError, undefined);
    const readBody = read.structuredContent as Record<string, unknown>;
    assert.equal(readBody.body, "Read-only upstream body");
    assert.equal(readBody.writable, false);
    assert.equal(readBody.commentsTruncated, true);
    assert.ok(Array.isArray(readBody.states));
    assert.ok(Array.isArray(readBody.linkedPullRequests));
    assert.ok(readBody.capabilities);

    // 3. create_issue
    const created = await client.callTool({
      name: "create_issue",
      arguments: { projectId: "/proj", scope: "acme/app", title: "New bug", body: "Steps", labels: ["bug"] },
    });
    assert.equal((created.structuredContent as { displayKey: string }).displayKey, "#43");

    // 4. comment_on_issue success + approval refusal
    const commented = await client.callTool({
      name: "comment_on_issue",
      arguments: { key: "42", projectId: "/proj", body: "Working on it" },
    });
    assert.equal(commented.isError, undefined);
    const refused = await client.callTool({
      name: "comment_on_issue",
      arguments: { url: "https://github.com/upstream/app/issues/99", body: "Blocked" },
    });
    assert.equal(refused.isError, true);

    // 5. set_issue_state
    const stateRes = await client.callTool({
      name: "set_issue_state",
      arguments: { key: "42", projectId: "/proj", state: "closed" },
    });
    assert.equal(stateRes.isError, undefined);

    // 6. link_issue
    const linked = await client.callTool({
      name: "link_issue",
      arguments: { url: "https://github.com/acme/app/issues/42", threadId: "task-1" },
    });
    assert.equal((linked.structuredContent as { alreadyLinked: boolean }).alreadyLinked, false);

    // 7. list_thread_issues
    const threadList = await client.callTool({
      name: "list_thread_issues",
      arguments: { threadId: "task-1" },
    });
    assert.equal((threadList.structuredContent as { issues: unknown[] }).issues.length, 1);

    // 8. unlink_issue
    const unlinked = await client.callTool({
      name: "unlink_issue",
      arguments: { key: "42", projectId: "/proj", threadId: "task-1" },
    });
    assert.equal((unlinked.structuredContent as { wasLinked: boolean }).wasLinked, true);

    // Invalid target (neither url nor key) fails with invalid params error.
    await assert.rejects(client.callTool({ name: "read_issue", arguments: {} }));
  });
});
