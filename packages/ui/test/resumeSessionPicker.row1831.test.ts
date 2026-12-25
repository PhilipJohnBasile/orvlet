import assert from "node:assert/strict";
import test from "node:test";
import type { OrvletMessageWithParts } from "@orvlet/shared";
import {
  RESUME_PREVIEW_MAX_CHARS,
  buildResumeCandidates,
  buildResumePreview,
  isResumeSlashCommandAvailable,
  resumeOriginOf,
  resumeSearchQuery,
  type ResumeListItem,
} from "../src/session-resume/resumeSessionModel.js";
import { parseV4VisibleSlashCommand } from "../src/v4/slashCommands.js";

// specs/composer-resume-session.md

const items: ResumeListItem[] = [
  { taskId: "sess_old", title: "Old chat", workspacePath: "/work/app", updatedAt: 10 },
  {
    taskId: "sess_cli",
    title: " Fix login redirect ",
    workspacePath: "/work/app",
    gitBranch: " fix/login ",
    updatedAt: 30,
    searchSnippet: "Branch: fix/login",
    origin: "cli",
  },
  { taskId: "sess_app", title: "App chat", workspacePath: "/work/app", updatedAt: 35, origin: "app" },
  { taskId: "sess_open", title: "Open task", workspacePath: "/work/app", updatedAt: 40 },
  {
    taskId: "sess_child",
    title: "Subagent",
    workspacePath: "/work/app",
    parentTaskId: "sess_cli",
    updatedAt: 50,
  },
  { taskId: "sess_arch", title: "Archived", workspacePath: "/work/app", updatedAt: 60, archived: true },
];

test("candidates exclude the open task, sub-agent children and archived tasks, newest first", () => {
  const candidates = buildResumeCandidates(items, { currentTaskId: "sess_open" });
  assert.deepEqual(
    candidates.map((candidate) => candidate.taskId),
    ["sess_app", "sess_cli", "sess_old"],
  );
  assert.deepEqual(candidates[1], {
    taskId: "sess_cli",
    title: "Fix login redirect",
    folder: "app",
    branch: "fix/login",
    updatedAt: 30,
    snippet: "Branch: fix/login",
    origin: "cli",
  });
  assert.equal("branch" in candidates[2]!, false);
  assert.equal(candidates[2]!.origin, "unknown", "an old row with no origin is not claimed as CLI");
});

test("the source filter keeps only sessions started from the CLI; unknown origins stay under All", () => {
  const cli = buildResumeCandidates(items, { currentTaskId: "sess_open", origin: "cli" });
  assert.deepEqual(cli.map((candidate) => candidate.taskId), ["sess_cli"]);
  assert.deepEqual(
    buildResumeCandidates(items, { currentTaskId: "sess_open", origin: "all" }).map((candidate) => candidate.taskId),
    ["sess_app", "sess_cli", "sess_old"],
  );
  assert.equal(resumeOriginOf(undefined), "unknown");
  assert.equal(resumeOriginOf("app"), "app");
  assert.equal(resumeOriginOf("cli"), "cli");
});

test("a query that names the project folder is a folder filter; other queries keep the task-index search", () => {
  assert.equal(resumeSearchQuery("App", "app"), "", "the folder name lists every session of the project");
  assert.equal(resumeSearchQuery("ap", "app"), "ap", "a partial folder name is an ordinary search");
  assert.equal(resumeSearchQuery(" login ", "app"), " login ");
  assert.equal(resumeSearchQuery("fix/login", "app"), "fix/login");
  assert.equal(resumeSearchQuery("", "app"), "");
});

let counter = 0;
function message(
  role: "user" | "assistant",
  parts: Array<Record<string, unknown>>,
  info: Record<string, unknown> = {},
): OrvletMessageWithParts {
  counter += 1;
  const id = `msg_${counter}`;
  return {
    info: { id, sessionID: "sess_cli", role, time: { created: counter }, ...info },
    parts: parts.map((part, index) => ({
      id: `${id}_${index}`,
      sessionID: "sess_cli",
      messageID: id,
      ...part,
    })),
  } as unknown as OrvletMessageWithParts;
}

test("preview shows the last user message and the last answer, not tool or private rows", () => {
  const messages = [
    message("user", [{ type: "text", text: "Fix the login redirect" }]),
    message("assistant", [{ type: "text", text: "Looking at the router." }]),
    message("user", [{ type: "text", text: "Now add a test\n\nfor it" }]),
    message("assistant", [
      { type: "text", text: "Let me check." },
      { type: "tool", tool: "Bash" },
      { type: "text", text: "Added the test; it passes." },
    ]),
    message(
      "user",
      [{ type: "text", text: "!!cat .env" }],
      { semantics: { providerVisibility: "hidden", source: "composer_shell_private" } },
    ),
  ];
  const preview = buildResumePreview(messages);
  assert.equal(preview.lastUser, "Now add a test for it");
  assert.equal(preview.lastAssistant, "Added the test; it passes.");
  assert.deepEqual(buildResumePreview([]), {});
});

test("preview is clipped to a bounded length", () => {
  const preview = buildResumePreview([
    message("user", [{ type: "text", text: "x".repeat(RESUME_PREVIEW_MAX_CHARS * 3) }]),
  ]);
  assert.equal(preview.lastUser?.length, RESUME_PREVIEW_MAX_CHARS);
  assert.ok(preview.lastUser?.endsWith("…"));
});

test("/resume is local only without arguments or attachments, and a CLI command of that name wins", () => {
  assert.deepEqual(parseV4VisibleSlashCommand(" /RESUME "), { kind: "resume", displayText: "/RESUME" });
  assert.equal(parseV4VisibleSlashCommand("/resume the login work"), null);
  assert.equal(parseV4VisibleSlashCommand("/resume", [{}]), null);
  assert.equal(isResumeSlashCommandAvailable(new Set(["cost"])), true);
  assert.equal(isResumeSlashCommandAvailable(new Set(["resume"])), false);
});
