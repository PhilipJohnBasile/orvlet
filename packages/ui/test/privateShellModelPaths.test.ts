// Run from packages/ui with: pnpm exec tsx --test test/privateShellModelPaths.test.ts
// specs/composer-context-references.md, "Private shell messages": the renderer paths that build a
// model request from a task (/fresh, /handoff and /worktree summaries, the next-prompt suggestion)
// and the paths that share a task (export, publishing, task bundles, /collab) leave out private
// `!!` rows.
import assert from "node:assert/strict";
import { test } from "node:test";
import { buildTaskContinuationDigest, type OrvletMessageWithParts } from "@orvlet/shared";
import type { ConversationRow, ConversationSnapshot } from "@orvlet/shared/orvlet-protocol-v4";
import { buildNextPromptMessages, nextPromptConversation } from "../src/v4/composer/promptSuggestions.ts";
import { buildConversationExport, collectConversationExportEntries } from "../src/lib/conversationExport.ts";
import { collectTaskBundleEntries } from "../src/lib/taskBundleExport.ts";
import { projectCollabTaskView } from "../src/collab/collabProjection.ts";

const SECRET_COMMAND = "!!cat ~/.netrc-private-marker";
const SECRET_OUTPUT = "private-output-marker";

let seq = 0;
function message(
  role: "user" | "assistant",
  text: string,
  source?: "composer_shell_private" | "composer_shell",
): OrvletMessageWithParts {
  seq += 1;
  return {
    info: {
      messageId: `msg_${seq}`,
      sessionId: "sess_a",
      role,
      time: { created: seq },
      ...(source
        ? {
            semantics: {
              origin: role === "user" ? "real_user" : "agent_runtime",
              kind: role === "user" ? "user_prompt" : "assistant_response",
              source,
              uiVisibility: "visible",
              providerVisibility: "hidden",
              transcriptVisibility: "visible",
            },
          }
        : {}),
    },
    parts:
      role === "user" || !source
        ? [{ type: "text", text }]
        : [{ type: "tool", tool: "Bash", state: { status: "completed", input: { command: text }, output: SECRET_OUTPUT } }],
  } as unknown as OrvletMessageWithParts;
}

test("the /fresh, /handoff and /worktree digest leaves out private rows", () => {
  const digest = buildTaskContinuationDigest([
    message("user", "Fix the parser"),
    message("assistant", "Done."),
    message("user", SECRET_COMMAND, "composer_shell_private"),
    message("assistant", SECRET_COMMAND.slice(2), "composer_shell_private"),
  ]);
  assert.equal(digest, "USER: Fix the parser\nASSISTANT: Done.");
});

function rows(): ConversationRow[] {
  const base = (rowId: number, turnId: string) => ({ rowId, turnId, createdAt: rowId, createdAtSeq: rowId });
  return [
    { ...base(1, "t1"), kind: "userInput", text: "Explain the build", origin: "realUser" },
    { ...base(2, "t1"), kind: "assistantText", text: "It uses tsc -b.", state: "done" },
    { ...base(3, "t2"), kind: "userInput", text: SECRET_COMMAND, origin: "realUser", privateShell: true },
    {
      ...base(4, "t2"),
      kind: "toolCall",
      toolCallId: "call_1",
      toolName: "Bash",
      status: "completed",
      input: { command: SECRET_COMMAND.slice(2) },
      output: SECRET_OUTPUT,
    },
    { ...base(5, "t3"), kind: "userInput", text: "Now add a test", origin: "realUser" },
    { ...base(6, "t3"), kind: "assistantText", text: "Added.", state: "done" },
  ] as unknown as ConversationRow[];
}

test("the next-prompt suggestion never sends a private row", () => {
  const conversation = nextPromptConversation(rows());
  assert.deepEqual(
    conversation.map((entry) => entry.text),
    ["Explain the build", "It uses tsc -b.", "Now add a test", "Added."],
  );
  const request = JSON.stringify(buildNextPromptMessages(rows()));
  assert.ok(!request.includes("netrc-private-marker"));
});

test("export, publishing and task bundles leave out every row of a private turn", () => {
  const entries = JSON.stringify(collectConversationExportEntries(rows()));
  assert.ok(!entries.includes("netrc-private-marker"), entries);
  assert.ok(entries.includes("Now add a test"));
  for (const format of ["markdown", "html", "json"] as const) {
    const text = buildConversationExport(rows(), { title: "T", exportedAt: new Date(0), format });
    assert.ok(!text.includes("netrc-private-marker"), format);
  }
  const bundle = JSON.stringify(collectTaskBundleEntries(rows()));
  assert.ok(!bundle.includes("netrc-private-marker"), bundle);
  assert.ok(!bundle.includes(SECRET_OUTPUT));
});

test("/collab guests never see a private turn", () => {
  const snapshot = {
    sessionId: "sess_a",
    meta: { title: "T" },
    rows: { window: rows(), firstRowId: 1 },
    control: { canStop: false },
    pendingInteractions: [],
  } as unknown as ConversationSnapshot;
  let view;
  try {
    view = projectCollabTaskView(snapshot, "T", "plain");
  } catch (error) {
    assert.fail(`projection failed: ${String(error)}`);
  }
  const text = JSON.stringify(view);
  assert.ok(!text.includes("netrc-private-marker"), text);
  assert.ok(text.includes("Now add a test"), text);
});
