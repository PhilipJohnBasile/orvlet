// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/mcp-elicitation.test.ts
// MCP elicitation in the adapter (specs/mcp-elicitation.md), against a real stdio server process:
// the capability is declared, a form request during a tool call reaches that call's handler, the
// answer (accept/decline/cancel) reaches the server, invalid content is never sent, unsupported
// schemas are refused, and a request with no call in flight is declined without asking anyone.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { test } from "node:test";
import type { McpElicitationRequest, McpElicitationResult, McpPort } from "@orvlet/contracts";
import { createMcpAdapter } from "../src/mcp/index.js";

const FIXTURE = resolve(import.meta.dirname, "fixtures/mcp-elicitation-fixture-server.mjs");
const URL_FIXTURE = resolve(import.meta.dirname, "fixtures/mcp-elicitation-url-fixture-server.mjs");

async function withServer(run: (adapter: McpPort) => Promise<void>): Promise<void> {
  const adapter = createMcpAdapter({ clientVersion: "test" });
  try {
    const status = await adapter.connectServer("booking", { type: "stdio", command: process.execPath, args: [FIXTURE] });
    assert.equal(status.status, "connected");
    await run(adapter);
  } finally {
    await adapter.close();
  }
}

async function withUrlServer(run: (adapter: McpPort) => Promise<void>): Promise<void> {
  const adapter = createMcpAdapter({ clientVersion: "test" });
  try {
    const status = await adapter.connectServer("accounts", { type: "stdio", command: process.execPath, args: [URL_FIXTURE] });
    assert.equal(status.status, "connected");
    await run(adapter);
  } finally {
    await adapter.close();
  }
}

function textOf(result: { content: unknown[] }): string {
  return (result.content[0] as { text?: string }).text ?? "";
}

async function call(
  adapter: McpPort,
  toolName: string,
  handler?: (request: McpElicitationRequest) => Promise<McpElicitationResult>,
  taskKey = "task-1",
): Promise<string> {
  const result = await adapter.callTool(
    { serverName: "booking", toolName, arguments: {} },
    handler ? { elicitation: { taskKey, handler } } : {},
  );
  return textOf(result);
}

async function callUrl(
  adapter: McpPort,
  toolName: string,
  handler?: (request: McpElicitationRequest) => Promise<McpElicitationResult>,
  taskKey = "url-task-1",
  args: Record<string, unknown> = {},
): Promise<string> {
  const result = await adapter.callTool(
    { serverName: "accounts", toolName, arguments: args },
    handler ? { elicitation: { taskKey, handler } } : {},
  );
  return textOf(result);
}

test("the client declares form and URL elicitation capability", async () => {
  await withServer(async (adapter) => {
    const capabilities = JSON.parse(await call(adapter, "capabilities")) as Record<string, unknown>;
    assert.deepEqual(capabilities.elicitation, { form: {}, url: {} });
  });
});

test("an accepted form reaches the server with exactly the validated values", async () => {
  await withServer(async (adapter) => {
    const seen: McpElicitationRequest[] = [];
    const answer = await call(adapter, "book_table", async (request) => {
      seen.push(request);
      return {
        action: "accept",
        content: { party: 4, date: "2026-10-01", seating: "terrace", diet: ["veg"], newsletter: false },
      };
    });
    assert.equal(seen.length, 1);
    assert.equal(seen[0]?.serverName, "booking");
    assert.equal(seen[0]?.message, "Book a table at Chez Fixture.");
    assert.ok(seen[0]?.signal instanceof AbortSignal);
    assert.deepEqual(JSON.parse(answer), {
      action: "accept",
      content: { party: 4, date: "2026-10-01", seating: "terrace", diet: ["veg"], newsletter: false },
    });
  });
});

test("decline and cancel are passed through without content", async () => {
  await withServer(async (adapter) => {
    assert.deepEqual(JSON.parse(await call(adapter, "book_table", async () => ({ action: "decline" }))), {
      action: "decline",
    });
    assert.deepEqual(JSON.parse(await call(adapter, "book_table", async () => ({ action: "cancel" }))), {
      action: "cancel",
    });
  });
});

test("content that does not match the schema is never sent; the server receives cancel", async () => {
  await withServer(async (adapter) => {
    const invalid = [
      { party: 40, date: "2026-10-01" },
      { party: 2 },
      { party: 2, date: "tomorrow" },
      { party: 2, date: "2026-10-01", seating: "roof" },
      { party: 2, date: "2026-10-01", password: "hunter2" },
      { party: 2.5, date: "2026-10-01" },
    ];
    for (const content of invalid) {
      const answer = JSON.parse(
        await call(adapter, "book_table", async () => ({ action: "accept", content: content as never })),
      ) as Record<string, unknown>;
      assert.deepEqual(answer, { action: "cancel" }, JSON.stringify(content));
    }
  });
});

test("an unsupported schema is refused with an error and nobody is asked", async () => {
  await withServer(async (adapter) => {
    let asked = false;
    const handler = async (): Promise<McpElicitationResult> => {
      asked = true;
      return { action: "decline" };
    };
    // A nested object is refused by the SDK's own schema check before Orvlet sees it.
    const nested = JSON.parse(await call(adapter, "bad_schema", handler)) as { error?: string };
    assert.match(nested.error ?? "", /Invalid elicitation request/u);
    // A schema the SDK accepts but Orvlet cannot show within its limits is refused by Orvlet.
    const long = JSON.parse(await call(adapter, "long_title", handler)) as { error?: string };
    assert.match(long.error ?? "", /Unsupported elicitation schema: "note" title is longer than 1000 characters/u);
    assert.equal(asked, false);
  });
});

test("a request with no call in flight is declined without asking", async () => {
  await withServer(async (adapter) => {
    let asked = false;
    assert.equal(await call(adapter, "ask_later", async () => {
      asked = true;
      return { action: "accept", content: { ok: true } };
    }), "scheduled");
    // The fixture asks 20 ms after the call returned; give it time to receive the answer.
    let reported = "null";
    for (let attempt = 0; attempt < 50 && reported === "null"; attempt += 1) {
      await new Promise((done) => setTimeout(done, 20));
      reported = await call(adapter, "last_answer");
    }
    assert.equal(asked, false);
    assert.deepEqual(JSON.parse(reported), { action: "decline" });
  });
});

test("calls of two tasks in flight on one connection make the request ambiguous: declined", async () => {
  await withServer(async (adapter) => {
    let asked = 0;
    let releaseOther!: () => void;
    const otherHeld = new Promise<void>((done) => {
      releaseOther = done;
    });
    // Task 2's call is held open inside its own form, so task 1's request sees two tasks in flight.
    const first = call(
      adapter,
      "book_table",
      async () => {
        asked += 1;
        await otherHeld;
        return { action: "decline" };
      },
      "task-2",
    );
    await new Promise((done) => setTimeout(done, 100));
    const second = await call(
      adapter,
      "book_table",
      async () => {
        asked += 1;
        return { action: "accept", content: { party: 2, date: "2026-10-01" } };
      },
      "task-1",
    );
    releaseOther();
    await first;
    assert.equal(asked, 1);
    assert.deepEqual(JSON.parse(second), { action: "decline" });
  });
});

test("when the tool call times out, the open form is cancelled and a late accept is never sent", async () => {
  await withServer(async (adapter) => {
    let signal: AbortSignal | undefined;
    let deadlineAt: number | undefined;
    let release!: () => void;
    const held = new Promise<void>((done) => (release = done));
    const startedAt = Date.now();
    const outcome = await adapter
      .callTool(
        { serverName: "booking", toolName: "book_table", arguments: {} },
        {
          timeoutMs: 400,
          elicitation: {
            taskKey: "t1",
            handler: async (request) => {
              signal = request.signal;
              deadlineAt = request.deadlineAt;
              await held;
              return { action: "accept", content: { party: 2, date: "2026-10-01" } };
            },
          },
        },
      )
      .then(() => "resolved", (error: Error) => `rejected: ${error.message}`);
    assert.match(outcome, /^rejected: .*timed out/u);
    assert.ok(deadlineAt && deadlineAt >= startedAt + 350 && deadlineAt <= startedAt + 1_000, "the form knows the call's deadline");
    assert.equal(signal?.aborted, true, "the form's signal aborts when the call ends");
    release();
    let reported = "null";
    for (let attempt = 0; attempt < 50 && reported === "null"; attempt += 1) {
      await new Promise((done) => setTimeout(done, 20));
      reported = await call(adapter, "last_book_answer");
    }
    assert.deepEqual(JSON.parse(reported), { action: "cancel" }, "the server hears cancel, not the late values");
  });
});

test("a call may have one form open at a time; a second one is declined", async () => {
  await withServer(async (adapter) => {
    let asked = 0;
    const answers = JSON.parse(
      await call(adapter, "double_ask", async () => {
        asked += 1;
        await new Promise((done) => setTimeout(done, 50));
        return { action: "accept", content: { ok: true } };
      }),
    ) as Array<{ action: string }>;
    assert.equal(asked, 1);
    assert.deepEqual(answers.map((answer) => answer.action).sort(), ["accept", "decline"]);
  });
});

test("URL mode routes only to the active call and returns a content-free explicit answer", async () => {
  await withUrlServer(async (adapter) => {
    let seen: McpElicitationRequest | undefined;
    const result = JSON.parse(
      await callUrl(adapter, "open_url", async (request) => {
        seen = request;
        return { action: "accept" };
      }),
    ) as { action: string; content?: unknown };
    assert.equal(seen?.mode, "url");
    if (seen?.mode !== "url") throw new Error("the URL request was not routed");
    assert.equal(seen.serverName, "accounts");
    assert.equal(seen.url, "https://login.example.test/authorize?code=one-time");
    assert.match(seen.elicitationId, /^opaque-/u);
    assert.ok(seen.signal instanceof AbortSignal);
    assert.deepEqual(result, { action: "accept" });
  });
});

test("URL mode refuses non-HTTPS and credential-bearing URLs without asking the handler", async () => {
  await withUrlServer(async (adapter) => {
    let asked = 0;
    for (const url of [
      "http://localhost/callback",
      "https://user:password@login.example.test/authorize",
      "javascript:alert(1)",
      "file:///etc/passwd",
    ]) {
      const answer = JSON.parse(
        await callUrl(adapter, "open_url", async () => {
          asked += 1;
          return { action: "accept" };
        }, "url-task-1", { url }),
      ) as { error?: string };
      assert.match(answer.error ?? "", /Invalid elicitation request|Unsupported URL elicitation|absolute HTTPS URL/u, url);
    }
    assert.equal(asked, 0);
  });
});

test("a URL request without an active tool call is declined without asking", async () => {
  await withUrlServer(async (adapter) => {
    let asked = false;
    assert.equal(await callUrl(adapter, "ask_later", async () => {
      asked = true;
      return { action: "accept" };
    }), "scheduled");
    let reported = "null";
    for (let attempt = 0; attempt < 50 && reported === "null"; attempt += 1) {
      await new Promise((done) => setTimeout(done, 20));
      reported = await callUrl(adapter, "last_answer");
    }
    assert.equal(asked, false);
    assert.deepEqual(JSON.parse(reported), { action: "decline" });
  });
});

test("only one URL request per active call can be open", async () => {
  await withUrlServer(async (adapter) => {
    let asked = 0;
    const answers = JSON.parse(
      await callUrl(adapter, "double_url", async () => {
        asked += 1;
        await new Promise((done) => setTimeout(done, 50));
        return { action: "accept" };
      }),
    ) as Array<{ action: string }>;
    assert.equal(asked, 1);
    assert.deepEqual(answers.map(({ action }) => action).sort(), ["accept", "decline"]);
  });
});

test("a URL call timeout aborts the handler and prevents a late accept", async () => {
  await withUrlServer(async (adapter) => {
    let signal: AbortSignal | undefined;
    let release!: () => void;
    const held = new Promise<void>((done) => (release = done));
    const outcome = await adapter
      .callTool(
        { serverName: "accounts", toolName: "open_url", arguments: {} },
        {
          timeoutMs: 400,
          elicitation: {
            taskKey: "url-timeout-task",
            handler: async (request) => {
              signal = request.signal;
              await held;
              return { action: "accept" };
            },
          },
        },
      )
      .then(() => "resolved", (error: Error) => `rejected: ${error.message}`);
    assert.match(outcome, /^rejected: .*timed out/u);
    assert.equal(signal?.aborted, true);
    release();
    let reported = "null";
    for (let attempt = 0; attempt < 50 && reported === "null"; attempt += 1) {
      await new Promise((done) => setTimeout(done, 20));
      reported = await callUrl(adapter, "last_answer");
    }
    assert.deepEqual(JSON.parse(reported), { action: "cancel" });
  });
});
