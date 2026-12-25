// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/search-sessions-tool.test.ts
// SearchSessions (specs/session-search.md) against a fake SessionSearchPort.
import assert from "node:assert/strict";
import test from "node:test";
import {
  SearchSessionsOutputSchema,
  SessionSearchUnavailableError,
  type SessionSearchPort,
} from "@orvlet/contracts";
import {
  formatSearchSessionsModelContent,
  searchSessionsToolEntry,
} from "../src/tool/handlers/search-sessions.ts";
import { registerBuiltInTools } from "../src/tool/handlers/index.ts";
import type { ToolEntry, ToolExecutionContext } from "../src/tool/types.ts";

function context(port?: SessionSearchPort): ToolExecutionContext {
  return {
    toolCallId: "call_1",
    traceId: "trace_1",
    abortSignal: new AbortController().signal,
    workingDirectory: "/work",
    workspaceRoot: "/work",
    sessionId: "sess_current",
    ...(port ? { sessionSearchPort: port } : {}),
  } as unknown as ToolExecutionContext;
}

function registeredNames(includeSessionSearch: boolean | undefined): string[] {
  const names: string[] = [];
  registerBuiltInTools(
    { register: (entry: ToolEntry) => names.push(entry.metadata.name) },
    includeSessionSearch === undefined ? {} : { includeSessionSearch },
  );
  return names;
}

test("SearchSessions is registered only with a session search port", () => {
  assert.ok(registeredNames(true).includes("SearchSessions"));
  assert.ok(!registeredNames(false).includes("SearchSessions"));
  assert.ok(!registeredNames(undefined).includes("SearchSessions"));
});

test("results carry ISO dates and session ids, and the asking session is passed to the port", async () => {
  const calls: unknown[] = [];
  const port: SessionSearchPort = {
    async search(input) {
      calls.push({ sessionId: input.sessionId, query: input.query, limit: input.limit });
      return {
        match: "fulltext",
        total: 3,
        results: [
          {
            sessionId: "sess_a",
            title: "Retry policy",
            createdAt: Date.UTC(2026, 0, 2),
            updatedAt: Date.UTC(2026, 0, 3),
            archived: false,
            snippets: ["...exponential backoff with jitter..."],
          },
        ],
      };
    },
  };
  const output = SearchSessionsOutputSchema.parse(
    await searchSessionsToolEntry.handler({ query: "backoff" }, context(port)),
  );
  assert.deepEqual(calls, [{ sessionId: "sess_current", query: "backoff", limit: 8 }]);
  assert.equal(output.status, "success");
  assert.equal(output.results[0]?.createdAt, "2026-01-02T00:00:00.000Z");
  const text = String(formatSearchSessionsModelContent(output));
  assert.match(text, /sessionId: sess_a/);
  assert.match(text, /ReadSessionContext/);
  assert.match(text, /2 more tasks match/);
});

test("an older Host is reported as unavailable, other errors as failed", async () => {
  const unavailable = SearchSessionsOutputSchema.parse(
    await searchSessionsToolEntry.handler(
      { query: "x" },
      context({
        search: async () => {
          throw new SessionSearchUnavailableError();
        },
      }),
    ),
  );
  assert.equal(unavailable.status, "unavailable");
  assert.match(String(formatSearchSessionsModelContent(unavailable)), /is unavailable/);

  const failed = SearchSessionsOutputSchema.parse(
    await searchSessionsToolEntry.handler(
      { query: "x" },
      context({
        search: async () => {
          throw new Error("database is locked");
        },
      }),
    ),
  );
  assert.equal(failed.status, "failed");
  assert.equal(failed.error, "database is locked");

  const noPort = SearchSessionsOutputSchema.parse(
    await searchSessionsToolEntry.handler({ query: "x" }, context()),
  );
  assert.equal(noPort.status, "unavailable");
});

test("an empty result tells the model to try other words", () => {
  const text = String(
    formatSearchSessionsModelContent({
      status: "success",
      query: 'a "b"',
      match: "none",
      total: 0,
      results: [],
    }),
  );
  assert.match(text, /count="0"/);
  assert.match(text, /query="a &quot;b&quot;"/);
});

test("without ReadSessionContext (compact profile) the follow-up hint does not name it", async () => {
  const port: SessionSearchPort = {
    search: async () => ({
      match: "fulltext",
      total: 1,
      results: [{ sessionId: "sess_a", title: "T", createdAt: 0, updatedAt: 0, archived: false, snippets: ["s"] }],
    }),
  };
  const ctx = { ...context(port), providerVisibleToolNames: ["Bash", "SearchSessions"] } as ToolExecutionContext;
  const output = await searchSessionsToolEntry.handler({ query: "t" }, ctx);
  const text = String(formatSearchSessionsModelContent(output));
  assert.doesNotMatch(text, /ReadSessionContext/);
  assert.match(text, /Search again/);
});
