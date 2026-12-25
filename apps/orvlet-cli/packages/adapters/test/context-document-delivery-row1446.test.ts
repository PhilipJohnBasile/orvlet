import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { runWithModelInvocationContext, type ModelContextDocumentCandidate } from "@orvlet/contracts";
import { captureDocumentDelivery } from "../src/model/context-document-delivery.js";
import { clearLastModelRequests, createLastModelRequestCaptureFetch, getLastModelRequest } from "../src/model/last-model-request.js";
import { lastModelRequestRecordSchema } from "@orvlet/shared/last-model-request";

function selected(text = "Document body."): ModelContextDocumentCandidate {
  return { sourcePath: "/work/rule.md", activation: "glob", activationReason: "Successful matching Read", state: "selected", reason: "Selected", sliceRevision: createHash("sha256").update(text).digest("hex"), matchText: text };
}
const candidates = { entries: [selected()], omitted: 0 };
const body = (content: string) => JSON.stringify({ messages: [{ role: "user", content }] });

test("only model input, never tool schemas or parameters, proves exact loaded slice delivery", () => {
  const included = captureDocumentDelivery(candidates, body("Document body."), undefined, (s) => s)!;
  assert.equal(included.entries[0]!.state, "included");
  const decoy = captureDocumentDelivery(candidates, JSON.stringify({ messages: [], tools: [{ description: "Document body." }], token: "Document body." }), undefined, (s) => s)!;
  assert.equal(decoy.entries[0]!.state, "selected");
  const transformed = captureDocumentDelivery(candidates, body("[FILTERED_1]"), undefined, (s) => s)!;
  assert.equal(transformed.entries[0]!.state, "selected");
  assert.ok(!JSON.stringify(included).includes("Document body."), "transient matching text is discarded");
});

test("compaction marks prior receipts historical; reattachment and changed revisions qualify independently", () => {
  const included = captureDocumentDelivery(candidates, body("Document body."), undefined, (s) => s)!;
  const configured = { entries: [{ ...selected(), matchText: undefined, state: "configured" as const }], omitted: 0 };
  const removed = captureDocumentDelivery(configured, body("Summary"), included, (s) => s)!;
  assert.equal(removed.entries[0]!.state, "historical");
  const reattached = captureDocumentDelivery({ entries: [selected("Changed rule.")], omitted: 0 }, body("Changed rule."), removed, (s) => s)!;
  assert.equal(reattached.entries[0]!.state, "included");
  assert.notEqual(reattached.entries[0]!.sliceRevision, included.entries[0]!.sliceRevision);
});

test("receipt redaction/bounds and invalid bodies cannot produce false Included", () => {
  const many = { entries: Array.from({ length: 280 }, (_, index) => ({ ...selected(), sourcePath: `/w/${index}` })), omitted: 3 };
  const captured = captureDocumentDelivery(many, "invalid json", undefined, (s) => s.replace("/w/", "[path]/"))!;
  assert.equal(captured.entries.length, 256);
  assert.equal(captured.omitted, 27);
  assert.ok(captured.entries.every((entry) => entry.state === "selected"));
  assert.equal(captureDocumentDelivery(undefined, body("Document body."), undefined, (s) => s), undefined);
});

test("production innermost capture is session keyed, unchanged and content free", async () => {
  clearLastModelRequests();
  let wire = "";
  const fetch = createLastModelRequestCaptureFetch((async (_input, init) => { wire = String(init?.body); return new Response("{}"); }) as typeof globalThis.fetch, { providerId: "synthetic" });
  await runWithModelInvocationContext({ metadata: { sessionId: "task-a" }, modelCall: { operation: "agent_step" } as never, contextDocuments: candidates }, () => fetch("http://127.0.0.1/synthetic", { body: body("Document body."), method: "POST" }));
  const record = getLastModelRequest("task-a")!;
  assert.equal(wire, body("Document body."));
  assert.equal(record.documents!.entries[0]!.state, "included");
  assert.equal(lastModelRequestRecordSchema.safeParse(record).success, true);
  assert.equal(getLastModelRequest("task-b"), null);
  clearLastModelRequests();
  assert.equal(getLastModelRequest("task-a"), null);
});
