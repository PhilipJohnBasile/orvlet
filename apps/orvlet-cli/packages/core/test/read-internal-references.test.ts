// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/read-internal-references.test.ts
// specs/internal-references.md, "Read tool": file:// resolves to a path inside the workspace before
// permissions run; task:// reads only tasks of this workspace; knowledge:// goes through the Host
// port and never asks for a secret file.
import assert from "node:assert/strict";
import test from "node:test";
import { KnowledgeSearchUnavailableError, type KnowledgeSearchPort, type SessionInfo } from "@orvlet/contracts";
import {
  readInternalReference,
  readInternalReferenceOf,
  resolveReadInternalReferenceInput,
} from "../src/tool/handlers/read-internal-reference.ts";
import { readToolEntry } from "../src/tool/handlers/read.ts";
import type { ToolExecutionContext } from "../src/tool/types.ts";

function session(id: string, directory: string): SessionInfo {
  return {
    id,
    projectID: "p",
    taskType: "main",
    slug: id,
    directory,
    title: `Task ${id}`,
    version: "1",
    time: { created: 1, updated: 2 },
  } as unknown as SessionInfo;
}

function context(overrides: Partial<ToolExecutionContext> = {}): ToolExecutionContext {
  const sessions = new Map([
    ["sess_here", session("sess_here", "/w/project")],
    ["sess_sub", session("sess_sub", "/w/project/packages/a")],
    ["sess_other", session("sess_other", "/w/other-project")],
  ]);
  return {
    sessionId: "sess_current",
    workspaceRoot: "/w/project",
    workingDirectory: "/w/project",
    abortSignal: new AbortController().signal,
    sessionStore: {
      getSession: async (id: string) => sessions.get(id) ?? null,
      messages: async () => [],
    },
    ...overrides,
  } as unknown as ToolExecutionContext;
}

test("file:// becomes a plain path inside the workspace and is refused outside it", () => {
  const resolved = resolveReadInternalReferenceInput(
    { file_path: "file:///w/project/src/app.ts", offset: 2 },
    { workingDirectory: "/w/project/src", workspaceRoot: "/w/project" },
  );
  assert.deepEqual(resolved, { result: true, input: { file_path: "/w/project/src/app.ts", offset: 2 } });
  const outside = resolveReadInternalReferenceInput({ file_path: "file:///etc/passwd" }, { workspaceRoot: "/w/project" });
  assert.equal(outside.result, false);
  assert.ok(!outside.result && /inside the workspace/.test(outside.message));
  const sibling = resolveReadInternalReferenceInput({ file_path: "file:///w/project-evil/a" }, { workspaceRoot: "/w/project" });
  assert.equal(sibling.result, false);
  const dots = resolveReadInternalReferenceInput({ file_path: "file:///w/project/../x" }, { workspaceRoot: "/w/project" });
  assert.equal(dots.result, false);
  // Plain paths and other references pass through unchanged.
  assert.deepEqual(resolveReadInternalReferenceInput({ file_path: "/w/project/a" }, {}), { result: true, input: { file_path: "/w/project/a" } });
  assert.deepEqual(resolveReadInternalReferenceInput({ file_path: "task://sess_1" }, {}), { result: true, input: { file_path: "task://sess_1" } });
  // A secret file named through file:// is an ordinary path afterwards, so the secret-file ask applies.
  assert.deepEqual(
    resolveReadInternalReferenceInput({ file_path: "file:///w/project/.env" }, { workspaceRoot: "/w/project" }),
    { result: true, input: { file_path: "/w/project/.env" } },
  );
});

test("task:// reads a task of this workspace and hides tasks of other workspaces", async () => {
  const reference = readInternalReferenceOf("task://sess_here");
  assert.deepEqual(reference, { kind: "task", sessionId: "sess_here" });
  const output = await readInternalReference(reference!, "task://sess_here", context());
  assert.equal(output.type, "text");
  assert.equal(output.filePath, "task://sess_here");
  assert.match(output.content, /Task sess_here \(sess_here\)/);
  await readInternalReference({ kind: "task", sessionId: "sess_sub" }, "task://sess_sub", context());
  await assert.rejects(
    readInternalReference({ kind: "task", sessionId: "sess_other" }, "task://sess_other", context()),
    /No task sess_other was found in this workspace/,
  );
  await assert.rejects(
    readInternalReference({ kind: "task", sessionId: "sess_missing" }, "task://sess_missing", context()),
    /No task sess_missing/,
  );
  // Through the Read tool itself (input schema, then the handler's reference branch).
  const viaTool = (await readToolEntry.handler({ file_path: "task://sess_here" }, context())) as { type: string; filePath: string };
  assert.deepEqual([viaTool.type, viaTool.filePath], ["text", "task://sess_here"]);
  assert.equal(readToolEntry.resolveInput, resolveReadInternalReferenceInput);
  assert.throws(() => readInternalReferenceOf("task://../x"), /task:\/\/<session id>/);
  assert.equal(readInternalReferenceOf("/w/project/a.ts"), null);
  assert.equal(readInternalReferenceOf("file:///w/project/a.ts"), null);
});

test("knowledge:// asks the Host port for this session and refuses secret paths without asking", async () => {
  const calls: unknown[] = [];
  const port: KnowledgeSearchPort = {
    search: async () => ({ method: "bm25", collections: [], results: [] }),
    readDocument: async (input) => {
      calls.push({ sessionId: input.sessionId, collection: input.collection, path: input.path });
      return { collectionId: "kc_1", collectionName: "Handbook", path: "/docs/intro.md", text: "Hello", truncated: false };
    },
  };
  const output = await readInternalReference(
    { kind: "knowledge", collection: "handbook", documentPath: "/intro.md" },
    "knowledge://handbook/intro.md",
    context({ knowledgeSearchPort: port }),
  );
  assert.equal(output.content, "Knowledge collection Handbook: /docs/intro.md\n\nHello");
  assert.deepEqual(calls, [{ sessionId: "sess_current", collection: "handbook", path: "/intro.md" }]);
  await assert.rejects(
    readInternalReference(
      { kind: "knowledge", collection: "handbook", documentPath: "/Users/me/.ssh/id_ed25519" },
      "knowledge://handbook/Users/me/.ssh/id_ed25519",
      context({ knowledgeSearchPort: port }),
    ),
    /may contain secrets/,
  );
  assert.equal(calls.length, 1);
  await assert.rejects(
    readInternalReference({ kind: "knowledge", collection: "h", documentPath: "/a.md" }, "knowledge://h/a.md", context()),
    /not available on this Orvlet host/,
  );
  const olderHost: KnowledgeSearchPort = {
    search: port.search,
    readDocument: async () => {
      throw new KnowledgeSearchUnavailableError("Knowledge documents are not available on this Orvlet host.");
    },
  };
  await assert.rejects(
    readInternalReference({ kind: "knowledge", collection: "h", documentPath: "/a.md" }, "knowledge://h/a.md", context({ knowledgeSearchPort: olderHost })),
    /not available on this Orvlet host/,
  );
});
