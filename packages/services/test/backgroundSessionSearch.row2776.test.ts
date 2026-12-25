// Background-session meaning search and local summary on the Host (row 2776). The encoder is a
// deterministic local fake; the transcript reader is the same read-only agent method the pane uses.
import assert from "node:assert/strict";
import test from "node:test";
import type { OrvletEmbedTextsResponse, OrvletMessageWithParts } from "@orvlet/shared";
import { createBackgroundSessionSearchService } from "../src/background-sessions/backgroundSessionSearchService.js";

const WORDS = ["invoice", "garden", "release"] as const;
function vectorFor(text: string): number[] {
  const lower = text.toLowerCase();
  return WORDS.map((word) => (lower.includes(word) ? 1 : 0));
}
function embed(request: { texts: readonly string[]; purpose?: string }): Promise<OrvletEmbedTextsResponse> {
  return Promise.resolve({ ok: true, identity: "fake|local|v1", vectors: request.texts.map(vectorFor) });
}
function message(role: "user" | "assistant", text: string): OrvletMessageWithParts {
  return {
    info: { role, id: `${role}-${text.slice(0, 6)}`, sessionId: "sess_1", time: { created: 1 } },
    parts: [{ type: "text", partId: `p-${text.slice(0, 6)}`, sessionId: "sess_1", messageId: `m-${text.slice(0, 6)}`, text }],
  } as unknown as OrvletMessageWithParts;
}

const transcripts: Record<string, OrvletMessageWithParts[]> = {
  sess_invoice: [message("user", "Pay the Acme invoice"), message("assistant", "The invoice is paid.")],
  sess_garden: [message("user", "Plant the garden"), message("assistant", "The garden is planted.")],
  sess_release: [message("user", "Write the release notes"), message("assistant", "The release notes are ready.")],
};

function service(overrides: { embed?: typeof embed } = {}) {
  return createBackgroundSessionSearchService({
    agent: {
      readSessionMessages: async ({ sessionId }) => transcripts[sessionId] ?? [],
    } as never,
    embed: overrides.embed ?? embed,
  });
}

test("meaning search ranks a transcript about the invoice above the garden and release", async () => {
  const result = await service().search({
    workspacePath: "/work",
    query: "which session handled the Acme invoice?",
    sessions: [
      { sessionId: "sess_invoice", title: "Billing" },
      { sessionId: "sess_garden", title: "Garden" },
      { sessionId: "sess_release", title: "Release" },
    ],
  });
  assert.equal(result.available, true);
  assert.equal(result.matches[0]?.sessionId, "sess_invoice");
  assert.ok(result.matches.every((match) => match.sessionId !== "sess_garden"));
  assert.match(result.matches[0]?.snippet ?? "", /Acme invoice/u);
});

test("meaning search reports a non-local encoder instead of sending the transcript", async () => {
  const result = await service({
    embed: async () => ({ ok: false, reason: "notLocal", errorMessage: "The chosen embeddings endpoint is not on this Mac." }),
  }).search({
    workspacePath: "/work",
    query: "invoice",
    sessions: [{ sessionId: "sess_invoice" }],
  });
  assert.equal(result.available, false);
  assert.equal(result.reason, "notLocal");
  assert.deepEqual(result.matches, []);
});

test("the local summary is extractive and names the task and latest answer", async () => {
  const result = await service().summarize({ workspacePath: "/work", sessionId: "sess_invoice" });
  assert.match(result.summary, /Task: Pay the Acme invoice/u);
  assert.match(result.summary, /Latest: The invoice is paid\./u);
  assert.equal(result.messages, 2);
});

test("an encoder that changes identity during a search is refused", async () => {
  let calls = 0;
  const result = await service({
    embed: async (request) => {
      calls += 1;
      return { ok: true, identity: calls === 1 ? "fake|one" : "fake|two", vectors: request.texts.map(vectorFor) };
    },
  }).search({
    workspacePath: "/work",
    query: "invoice",
    sessions: [{ sessionId: "sess_invoice" }, { sessionId: "sess_garden" }],
  });
  assert.equal(result.available, false);
  assert.match(result.errorMessage ?? "", /changed/u);
});
