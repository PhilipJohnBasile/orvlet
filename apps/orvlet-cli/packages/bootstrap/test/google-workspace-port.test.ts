// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/google-workspace-port.test.ts
// ExportGoogleWorkspace port (specs/google-docs-slides-export.md): forwards the runtime's own workspace
// binding and the request, validates the Host's answer with the shared schema, and reports an older
// Host (method not found) as unavailable instead of failing.
import assert from "node:assert/strict";
import test from "node:test";
import { orvletProtocolMethods, type OrvletWorkspaceRef } from "@orvlet/shared";
import { createProtocolGoogleWorkspacePort } from "../src/orvlet-protocol/google-workspace-port.js";
import { ProtocolRequestError, type OrvletProtocolAgentServerContext } from "../src/orvlet-protocol/server-types.js";

const workspace: OrvletWorkspaceRef = { workspacePath: "/work/project", workspaceKey: "workspace-key-1" };
const content = { title: "Plan", blocks: [{ type: "paragraph", runs: [{ text: "Hi" }] }] };

function contextFor(answer: unknown | Error) {
  const calls: unknown[][] = [];
  const context = {
    requestClient: async (...args: unknown[]) => {
      calls.push(args);
      if (answer instanceof Error) throw answer;
      return (args[2] as { parse(value: unknown): unknown }).parse(answer);
    },
  } as unknown as OrvletProtocolAgentServerContext;
  return { calls, port: createProtocolGoogleWorkspacePort(context, workspace) };
}

test("export forwards the workspace binding, content and idempotency key, and maps the Host answer", async () => {
  const { calls, port } = contextFor({ ok: true, status: "verified", message: "done", identity: "owner@example.com", remoteId: "file1", url: "https://docs.google.com/document/d/file1/edit" });
  const result = await port.export({ sessionId: "s1", kind: "document", content, folderId: "folder-123", requestId: "request-0001" });
  assert.deepEqual(result, { ok: true, status: "verified", message: "done", identity: "owner@example.com", remoteId: "file1", url: "https://docs.google.com/document/d/file1/edit" });
  assert.equal(calls[0]![0], orvletProtocolMethods.interactionGoogleWorkspaceExport);
  const params = calls[0]![1] as Record<string, unknown>;
  assert.deepEqual(params.workspace, workspace);
  assert.equal(params.sessionId, "s1");
  assert.equal(params.exportRequestId, "request-0001");
  assert.equal(params.folderId, "folder-123");
  assert.deepEqual(params.content, content);
});

test("a Host failure and an older Host are reported, not thrown", async () => {
  const failed = contextFor({ ok: false, code: "offline", errorMessage: "Work offline is on." });
  assert.deepEqual(await failed.port.export({ sessionId: "s1", kind: "deck", content: {} }), { ok: false, code: "offline", message: "Work offline is on." });
  const older = contextFor(new ProtocolRequestError(-32601, "Method not found"));
  const result = await older.port.describe({ sessionId: "s1" });
  assert.equal(result.ok, false);
  assert.ok(!result.ok && result.code === "unavailable");
  const other = contextFor(new ProtocolRequestError(-32000, "boom"));
  await assert.rejects(other.port.export({ sessionId: "s1", kind: "deck", content: {} }), /boom/u);
});

test("describe asks the Host for the signed-in account only", async () => {
  const { calls, port } = contextFor({ ok: true, identity: "owner@example.com" });
  assert.deepEqual(await port.describe({ sessionId: "s1" }), { ok: true, identity: "owner@example.com" });
  assert.equal(calls[0]![0], orvletProtocolMethods.interactionGoogleWorkspaceDescribe);
  assert.equal("content" in (calls[0]![1] as object), false);
});

// In-place edits (specs/google-workspace-in-place-edit.md, row 1657).
test("edit forwards the runtime's workspace and the request, and validates the Host's answer", async () => {
  const proposal = { proposalDigest: "a".repeat(64), kind: "document", fileId: "doc1657aaaaaaaaaaaaaa", title: "Plan", account: "owner@example.com", basedOn: "rev-1", diff: [{ location: "Paragraph 2", before: "a", after: "b" }] };
  const { calls, port } = contextFor({ ok: true, action: "describe", proposal });
  const result = await port.edit!({ sessionId: "s1", action: "describe", proposalDigest: "a".repeat(64) });
  assert.deepEqual(result, { ok: true, action: "describe", proposal });
  assert.equal(calls[0]![0], orvletProtocolMethods.interactionGoogleWorkspaceEdit);
  const params = calls[0]![1] as Record<string, unknown>;
  assert.deepEqual(params.workspace, workspace);
  assert.equal(params.sessionId, "s1");
  assert.equal(params.action, "describe");
  assert.equal("abortSignal" in params, false);

  const bad = contextFor({ ok: true, action: "describe", proposal: { ...proposal, diff: [] } });
  await assert.rejects(bad.port.edit!({ sessionId: "s1", action: "describe", proposalDigest: "a".repeat(64) }), "an empty diff is not a proposal");
  const failed = contextFor({ ok: false, code: "superseded", errorMessage: "Not current." });
  assert.deepEqual(await failed.port.edit!({ sessionId: "s1", action: "apply", proposalDigest: "a".repeat(64), shownDiff: proposal.diff }), { ok: false, code: "superseded", message: "Not current." });
  const older = contextFor(new ProtocolRequestError(-32601, "Method not found"));
  const unavailable = await older.port.edit!({ sessionId: "s1", action: "read", file: "document:doc1657aaaaaaaaaaaaaa" });
  assert.ok(!unavailable.ok && unavailable.code === "unavailable");
});
