// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/private-composer-messages.test.ts
// specs/composer-context-references.md, "Private shell messages": one predicate decides which
// stored messages never reach a model, and the session reads that feed models (ReadSessionContext,
// task:// references, workflow actors reading their parent) leave them out.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { MessageWithParts, SessionInfo } from "@orvlet/contracts";
import {
  isPrivateComposerMessage,
  withoutPrivateComposerMessages,
} from "../src/session-context/private-messages.ts";
import { buildSessionContextMaterial } from "../src/session-context/read-session-context.ts";

let seq = 0;
function message(
  role: "user" | "assistant",
  text: string,
  semantics?: { source?: string; providerVisibility: "visible" | "hidden"; kind: string; origin: string },
): MessageWithParts {
  const id = `msg_${++seq}`;
  return {
    info: {
      id,
      sessionID: "sess_a",
      role,
      time: { created: 1_790_000_000_000 + seq },
      ...(semantics
        ? { semantics: { ...semantics, uiVisibility: "visible", transcriptVisibility: "visible" } }
        : {}),
    },
    parts: [{ id: `part_${seq}`, sessionID: "sess_a", messageID: id, type: "text", text }],
  } as unknown as MessageWithParts;
}

const privatePrompt = message("user", "!!cat ~/.netrc", {
  source: "composer_shell_private",
  providerVisibility: "hidden",
  kind: "user_prompt",
  origin: "real_user",
});
const shellRow = message("assistant", "machine example.com password PRIVATEOUT", {
  source: "composer_shell",
  providerVisibility: "hidden",
  kind: "assistant_response",
  origin: "agent_runtime",
});
const ordinary = [message("user", "What does the build do?"), message("assistant", "It compiles the app.")];
// A provider-hidden timeline notice that is not a composer message stays a matter for its own rules.
const timeline = message("assistant", "Model changed", {
  providerVisibility: "hidden",
  kind: "timeline_event",
  origin: "system",
});

test("the predicate covers private prompts and shell rows only", () => {
  assert.equal(isPrivateComposerMessage(privatePrompt.info), true);
  assert.equal(isPrivateComposerMessage(shellRow.info), true);
  assert.equal(isPrivateComposerMessage(ordinary[0]!.info), false);
  assert.equal(isPrivateComposerMessage(timeline.info), false);
  // A visible message that merely names the source is not hidden from providers.
  assert.equal(
    isPrivateComposerMessage({ semantics: { source: "composer_shell", providerVisibility: "visible" } }),
    false,
  );
  assert.deepEqual(
    withoutPrivateComposerMessages([ordinary[0]!, privatePrompt, shellRow, ordinary[1]!]).map((entry) => entry.info.id),
    [ordinary[0]!.info.id, ordinary[1]!.info.id],
  );
});

test("session context material (ReadSessionContext, task:// reads) never includes them", () => {
  const session = { id: "sess_a", title: "Shell command", directory: "/work", time: { created: 1, updated: 2 } } as unknown as SessionInfo;
  for (const strategy of ["handoff", "relevant"] as const) {
    const material = buildSessionContextMaterial({
      messages: [ordinary[0]!, privatePrompt, shellRow, ordinary[1]!],
      query: strategy === "relevant" ? "netrc password build" : "",
      session,
      strategy,
    });
    const everything = JSON.stringify(material);
    assert.match(everything, /It compiles the app\./u);
    assert.doesNotMatch(everything, /cat ~\/\.netrc|PRIVATEOUT/u, strategy);
  }
});

test("the approval reviewer is never asked about a private command", async () => {
  const { reviewApprovalRequest } = await import("../src/runtime/approval-review.ts");
  const outcome = await reviewApprovalRequest.call(
    { privateShellCommandActive: true } as never,
    { mode: "auto", timeoutMs: 1_000, toolName: "Bash", input: { command: "cat ~/.netrc" }, riskLevel: "medium" } as never,
  );
  assert.deepEqual(outcome, { kind: "aborted" });
});
