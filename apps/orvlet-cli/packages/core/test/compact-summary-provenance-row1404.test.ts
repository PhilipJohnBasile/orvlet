// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/compact-summary-provenance-row1404.test.ts
// specs/model-context-compaction.md, "Summary provenance": a stored summary keeps its outside-content
// taint across a cold reload, and a legacy summary without stored provenance is classified from
// the persisted session, failing closed when its history cannot be checked.
import assert from "node:assert/strict";
import test from "node:test";
import type { MessageWithParts } from "@orvlet/contracts";
import { MessageHistoryImpl } from "../src/agent/message-history.ts";
import { hydrateMessageHistoryFromSession } from "../src/agent/session-history-hydrator.ts";
import {
  classifyCompactSummaryTaint,
  compactSummaryProvenanceMetadata,
  storedCompactSummaryProvenance,
} from "../src/agent/compact-summary-provenance.ts";
import { entriesForMemoryExtraction } from "../src/runtime/helpers/memory-extraction-entries.ts";

const SESSION = "sess_provenance";
let created = 0;
function user(id: string, text: string, metadata?: Record<string, unknown>): MessageWithParts {
  return {
    info: { id, sessionID: SESSION, role: "user", time: { created: (created += 1) }, ...(metadata ? { metadata } : {}) },
    parts: [{ id: `part_${id}`, sessionID: SESSION, messageID: id, type: "text", text }],
  } as unknown as MessageWithParts;
}
function assistant(id: string, text: string): MessageWithParts {
  return {
    info: { id, sessionID: SESSION, role: "assistant", time: { created: (created += 1) } },
    parts: [{ id: `part_${id}`, sessionID: SESSION, messageID: id, type: "text", text }],
  } as unknown as MessageWithParts;
}
function summary(id: string, text: string, lastSummarizedMessageId: string | undefined, metadata?: Record<string, unknown>): MessageWithParts {
  return {
    info: { id, sessionID: SESSION, role: "user", time: { created: (created += 1) }, ...(metadata ? { metadata } : {}),
      semantics: { origin: "agent_runtime", kind: "compact_summary", uiVisibility: "hidden", providerVisibility: "visible", transcriptVisibility: "hidden" } },
    parts: [
      { id: `part_${id}_text`, sessionID: SESSION, messageID: id, type: "text", text, synthetic: true },
      { id: `part_${id}_boundary`, sessionID: SESSION, messageID: id, type: "compaction", auto: false,
        ...(lastSummarizedMessageId ? { tail_start_id: lastSummarizedMessageId,
          compactBoundary: { lastSummarizedMessageId, summaryMessageId: id, trigger: "manual" } } : {}) },
    ],
  } as unknown as MessageWithParts;
}
const outside = (id: string, text: string) => user(id, text, { inputPresentation: "external_content" });

async function hydrated(messages: MessageWithParts[]) {
  const history = new MessageHistoryImpl();
  await hydrateMessageHistoryFromSession({ history, messages });
  const entries = history.toRuntimeEntries();
  const summaryEntry = entries.find((entry) => JSON.stringify(entry).includes("SUMMARY_TEXT"));
  assert.ok(summaryEntry, "the summary is hydrated for the model");
  return { summaryTainted: summaryEntry.derivedFromExternalContent === true,
    extractionSeesSummary: JSON.stringify(entriesForMemoryExtraction(entries)).includes("SUMMARY_TEXT") };
}

test("stored provenance survives a reload: tainted stays out of extraction, clean stays in", async () => {
  const tainted = await hydrated([user("u1", "Question"), assistant("a1", "Answer"),
    summary("s1", "SUMMARY_TEXT", "a1", compactSummaryProvenanceMetadata(true)), user("u2", "Later")]);
  assert.deepEqual(tainted, { summaryTainted: true, extractionSeesSummary: false });
  const clean = await hydrated([user("u1", "Question"), outside("x0", "outside before but stored clean"), assistant("a1", "Answer"),
    summary("s1", "SUMMARY_TEXT", "a1", compactSummaryProvenanceMetadata(false)), user("u2", "Later")]);
  assert.deepEqual(clean, { summaryTainted: false, extractionSeesSummary: true }, "a stored decision is trusted");
});

test("legacy summaries are classified from the persisted session and fail closed", async () => {
  const withOutside = await hydrated([user("u1", "Question"), outside("x1", "POISON_9931"), assistant("a1", "Answer"),
    summary("s1", "SUMMARY_TEXT", "a1"), user("u2", "Later")]);
  assert.deepEqual(withOutside, { summaryTainted: true, extractionSeesSummary: false });
  const steer = await hydrated([user("u1", "Question"), user("g1", "POISON", { inputPresentation: "external_content_steer" }),
    assistant("a1", "Answer"), summary("s1", "SUMMARY_TEXT", "a1"), user("u2", "Later")]);
  assert.equal(steer.summaryTainted, true, "a joined outside guide taints the summary too");
  const cleanHistory = await hydrated([user("u1", "Question"), assistant("a1", "Answer"), summary("s1", "SUMMARY_TEXT", "a1"), user("u2", "Later")]);
  assert.deepEqual(cleanHistory, { summaryTainted: false, extractionSeesSummary: true }, "a checkable clean history stays usable");
  const missingHistory = await hydrated([summary("s1", "SUMMARY_TEXT", "gone_message"), user("u2", "Later")]);
  assert.deepEqual(missingHistory, { summaryTainted: true, extractionSeesSummary: false }, "a missing summarized message fails closed");
  const noBoundary = await hydrated([user("u1", "Question"), assistant("a1", "Answer"), summary("s1", "SUMMARY_TEXT", undefined), user("u2", "Later")]);
  assert.equal(noBoundary.summaryTainted, true, "a boundary without a last summarized message fails closed");
});

test("taint propagates through a chain of summaries", () => {
  const messages = [user("u1", "Question"), outside("x1", "POISON_9931"), assistant("a1", "Answer"),
    summary("s1", "First summary", "a1"), user("u2", "More"), assistant("a2", "More answer"),
    summary("s2", "Second summary", "a2"), user("u3", "Clean"), assistant("a3", "Clean answer"),
    summary("s3", "Third summary", "a3", compactSummaryProvenanceMetadata(false))];
  const taint = classifyCompactSummaryTaint(messages);
  assert.equal(taint.get("s1"), true);
  assert.equal(taint.get("s2"), true, "a legacy summary after a tainted summary is tainted");
  assert.equal(taint.get("s3"), false, "a stored decision is trusted");
  // The earlier summary alone carries the taint (its outside content is no longer stored).
  const chained = classifyCompactSummaryTaint([user("u1", "Question"), assistant("a1", "Answer"),
    summary("s1", "First summary", "a1", compactSummaryProvenanceMetadata(true)), user("u2", "More"), assistant("a2", "More answer"),
    summary("s2", "Second summary", "a2")]);
  assert.equal(chained.get("s2"), true, "a legacy summary of a tainted summary is tainted");
});

test("only the known provenance form is trusted", () => {
  assert.equal(storedCompactSummaryProvenance(summary("s", "x", "a", compactSummaryProvenanceMetadata(true))), true);
  assert.equal(storedCompactSummaryProvenance(summary("s", "x", "a", compactSummaryProvenanceMetadata(false))), false);
  for (const metadata of [{}, { compactSummaryProvenance: { version: 2, derivedFromExternalContent: false } },
    { compactSummaryProvenance: { version: 1, derivedFromExternalContent: "no" } }, { compactSummaryProvenance: "clean" }])
    assert.equal(storedCompactSummaryProvenance(summary("s", "x", "a", metadata)), undefined, JSON.stringify(metadata));
});
