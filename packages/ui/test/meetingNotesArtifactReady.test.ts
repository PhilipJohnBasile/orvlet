import assert from "node:assert/strict";
import test from "node:test";
import { conversationRowSchema, type ConversationRow } from "@orvlet/shared/orvlet-protocol-v4";
import { meetingNotesArtifactState, type MeetingNotesArtifactExpectation } from "../src/lib/meetingNotesArtifactReady.js";

const EXPECTATION: MeetingNotesArtifactExpectation = {
  afterRowId: 10,
  message: "Write today's meeting notes and save the artifact.",
  relativePath: "meeting-notes/2026-09-30 Weekly sync.md",
  workspacePath: "/Users/test/project",
};

function userInput(rowId = 11, turnId = "turn-1"): Extract<ConversationRow, { kind: "userInput" }> {
  const parsed = conversationRowSchema.parse({
    rowId,
    turnId,
    kind: "userInput",
    createdAt: 1,
    createdAtSeq: rowId,
    origin: "realUser",
    text: EXPECTATION.message,
  });
  if (parsed.kind !== "userInput") throw new Error("Expected a validated user input row.");
  return parsed;
}

function header(
  state: "running" | "completedSuccess" | "completedInterrupted" | "failed" = "running",
): Extract<ConversationRow, { kind: "turnHeader" }> {
  const parsed = conversationRowSchema.parse({
    rowId: 12,
    turnId: "turn-1",
    kind: "turnHeader",
    createdAt: 2,
    createdAtSeq: 12,
    origin: "userInput",
    state,
    executionKind: "agent",
    startedAt: 2,
    ...(state === "running" ? {} : { endedAt: 3 }),
  });
  if (parsed.kind !== "turnHeader") throw new Error("Expected a validated turn header row.");
  return parsed;
}

function writeTool(
  filePath: string,
  status: "running" | "pendingApproval" | "success" | "error" = "success",
  turnId = "turn-1",
  includeUpdateDisplay = false,
): Extract<ConversationRow, { kind: "toolCall" }> {
  const input = { file_path: filePath, content: "# Meeting notes\n" };
  const parsed = conversationRowSchema.parse({
    rowId: 13,
    turnId,
    kind: "toolCall",
    createdAt: 3,
    createdAtSeq: 13,
    toolCallId: "write-1",
    toolName: "Write",
    status,
    inputText: JSON.stringify(input),
    input,
    ...(status === "success"
      ? {
          output: {
            text: includeUpdateDisplay
              ? `The file ${filePath} has been updated successfully.`
              : `File created successfully at: ${filePath}`,
            ...(includeUpdateDisplay
              ? {
                  display: {
                    kind: "file_diff",
                    filePath,
                    additions: 1,
                    deletions: 0,
                    structuredPatch: [
                      { oldStart: 0, oldLines: 0, newStart: 1, newLines: 1, lines: ["+# Meeting notes"] },
                    ],
                  },
                }
              : {}),
          },
        }
      : {}),
  });
  if (parsed.kind !== "toolCall") throw new Error("Expected a validated tool call row.");
  return parsed;
}

test("prompt acceptance and a running Write do not qualify the artifact or discard audio", () => {
  assert.equal(meetingNotesArtifactState([userInput(), header(), writeTool("meeting-notes/2026-09-30 Weekly sync.md", "running")], EXPECTATION), "waiting");
  assert.equal(meetingNotesArtifactState([userInput(), header(), writeTool("meeting-notes/2026-09-30 Weekly sync.md", "pendingApproval")], EXPECTATION), "waiting");
});

test("a successful new-file Write with the validated result output qualifies in the matching completed turn", () => {
  const createdWrite = writeTool("meeting-notes/2026-09-30 Weekly sync.md");
  assert.equal(createdWrite.output?.display, undefined, "new-file Write results have no file diff display");
  assert.equal(meetingNotesArtifactState([userInput(), createdWrite, header("completedSuccess")], EXPECTATION), "ready");
  const absoluteWrite = writeTool("/Users/test/project/meeting-notes/2026-09-30 Weekly sync.md");
  assert.equal(meetingNotesArtifactState([userInput(), absoluteWrite, header("completedSuccess")], EXPECTATION), "ready");
  assert.equal(meetingNotesArtifactState([userInput(), writeTool("meeting-notes/elsewhere.md"), header("completedSuccess")], EXPECTATION), "not-ready");
  assert.equal(meetingNotesArtifactState([userInput(), writeTool("meeting-notes/2026-09-30 Weekly sync.md", "error"), header("completedSuccess")], EXPECTATION), "not-ready");
  assert.equal(meetingNotesArtifactState([userInput(), writeTool("meeting-notes/2026-09-30 Weekly sync.md", "success", "another-turn"), header("completedSuccess")], EXPECTATION), "not-ready");
});

test("an existing-file Write reads its runtime-validated diff from output.display and requires the expected path", () => {
  const updatedWrite = writeTool("meeting-notes/2026-09-30 Weekly sync.md", "success", "turn-1", true);
  assert.equal(updatedWrite.display, undefined, "file diffs are not part of the row's call-display union");
  assert.equal(updatedWrite.output?.display?.kind, "file_diff");
  assert.equal(meetingNotesArtifactState([userInput(), updatedWrite, header("completedSuccess")], EXPECTATION), "ready");
  const mismatchedDisplayWrite = conversationRowSchema.parse({
    ...updatedWrite,
    output: {
      ...updatedWrite.output,
      display: {
        kind: "file_diff",
        filePath: "meeting-notes/other.md",
        additions: 1,
        deletions: 0,
        structuredPatch: [{ oldStart: 0, oldLines: 0, newStart: 1, newLines: 1, lines: ["+# Other"] }],
      },
    },
  });
  assert.equal(mismatchedDisplayWrite.kind, "toolCall");
  if (mismatchedDisplayWrite.kind !== "toolCall") throw new Error("Expected a validated tool call row.");
  assert.equal(meetingNotesArtifactState([userInput(), mismatchedDisplayWrite, header("completedSuccess")], EXPECTATION), "not-ready");
});

test("writes outside the task workspace and non-content tools cannot trigger Trash", () => {
  const externalWrite = writeTool("/tmp/other/meeting-notes/2026-09-30 Weekly sync.md");
  const parsedBash = conversationRowSchema.parse({
    ...writeTool("meeting-notes/2026-09-30 Weekly sync.md"),
    toolName: "Bash",
    output: { text: "command completed", display: { kind: "bash_output", output: "", truncated: false } },
  });
  if (parsedBash.kind !== "toolCall") throw new Error("Expected a validated tool call row.");
  const bash = parsedBash;
  assert.equal(meetingNotesArtifactState([userInput(), externalWrite, header("completedSuccess")], EXPECTATION), "not-ready");
  assert.equal(meetingNotesArtifactState([userInput(), bash, header("completedSuccess")], EXPECTATION), "not-ready");
});

test("stale matching prompts, interrupted runs and failed turns preserve the recording", () => {
  const old = userInput(9);
  const newPrompt = userInput(11);
  assert.equal(meetingNotesArtifactState([old], EXPECTATION), "waiting");
  assert.equal(meetingNotesArtifactState([newPrompt, header("completedInterrupted"), writeTool("meeting-notes/2026-09-30 Weekly sync.md")], EXPECTATION), "not-ready");
  assert.equal(meetingNotesArtifactState([newPrompt, header("failed"), writeTool("meeting-notes/2026-09-30 Weekly sync.md")], EXPECTATION), "not-ready");
});

test("the task must complete successfully and a malformed or unsafe requested path never qualifies", () => {
  assert.equal(meetingNotesArtifactState([userInput(), writeTool("meeting-notes/2026-09-30 Weekly sync.md")], EXPECTATION), "waiting");
  assert.equal(meetingNotesArtifactState([userInput(), writeTool("meeting-notes/../private.md"), header("completedSuccess")], EXPECTATION), "not-ready");
  assert.equal(
    meetingNotesArtifactState(
      [userInput(), { ...writeTool("meeting-notes/2026-09-30 Weekly sync.md"), output: undefined }, header("completedSuccess")],
      EXPECTATION,
    ),
    "not-ready",
  );
});
