// Run with: pnpm exec tsx --test packages/ui/test/multiAgentCommands.test.ts
// specs/multi-agent-commands.md: parsing `/boost` and `/review`, the app command entries, the checks a
// boost runs from the dialog's selection, the revision review candidates, and the prompt-size gate for
// `/teamwork` and `/research`.
import assert from "node:assert/strict";
import test from "node:test";
import {
  MULTI_AGENT_APP_COMMANDS,
  parseBoostSlashCommand,
  parseReviewSlashCommand,
} from "../src/v4/multiAgentSlashCommands.ts";
import { isWorkflowCommandText, resolveWorkflowPromptSizeNotice, WORKFLOW_BACKED_COMMAND_NAMES } from "../src/v4/workflowPromptSize.ts";
import {
  describeReviewerResult,
  formatChangeReviewConsensus,
  getRevisionReviewKey,
  revisionReviewCandidates,
  revisionReviewFingerprint,
} from "../src/lib/revisionReview.ts";
import { collectChangeReviewFiles } from "../src/lib/changeReview.ts";
import { boostChecksFromSelection, boostChecksHeadline, boostReviewHeadline } from "../src/attempts/attemptsModel.ts";

test("parses /boost with an optional attempt count", () => {
  assert.equal(parseBoostSlashCommand("/review x"), null);
  assert.equal(parseBoostSlashCommand("/booster x"), null);
  assert.deepEqual(parseBoostSlashCommand("/boost Fix the failing test"), { ok: true, task: "Fix the failing test", attempts: 2 });
  assert.deepEqual(parseBoostSlashCommand("/boost --attempts 3 Fix it\nwell"), { ok: true, task: "Fix it\nwell", attempts: 3 });
  assert.deepEqual(parseBoostSlashCommand("/boost --attempts=4 Fix"), { ok: true, task: "Fix", attempts: 4 });
  assert.deepEqual(parseBoostSlashCommand("/boost -n 2 Fix"), { ok: true, task: "Fix", attempts: 2 });
  assert.deepEqual(parseBoostSlashCommand("/boost --attempts 9 Fix"), { ok: false, message: "Choose between 2 and 4 attempts." });
  assert.deepEqual(parseBoostSlashCommand("/boost"), { ok: false, message: "Describe the task after /boost." });
  assert.deepEqual(parseBoostSlashCommand("/boost --attempts 3"), { ok: false, message: "Describe the task after /boost." });
});

test("parses /review targets", () => {
  assert.equal(parseReviewSlashCommand("/reviews"), null);
  assert.deepEqual(parseReviewSlashCommand("/review"), { ok: true, target: "" });
  assert.deepEqual(parseReviewSlashCommand("/review  main...feature/x "), { ok: true, target: "main...feature/x" });
  assert.deepEqual(parseReviewSlashCommand("/review HEAD~2"), { ok: true, target: "HEAD~2" });
  assert.equal(parseReviewSlashCommand("/review --output=x")?.ok, false);
  assert.equal(parseReviewSlashCommand("/review main feature")?.ok, false);
});

test("parses the /review parallel reviewer flags (specs/multi-agent-commands.md)", () => {
  const models = [
    { providerId: "local", modelId: "qwen/coder" },
    { providerId: "cloud", modelId: "big" },
    { providerId: "lan", modelId: "mid" },
  ];
  assert.deepEqual(parseReviewSlashCommand("/review --parallel main", models), {
    ok: true,
    target: "main",
    reviewers: [{ focus: "correctness" }, { focus: "security" }, { focus: "tests" }],
  });
  assert.deepEqual(parseReviewSlashCommand("/review --models local/qwen/coder,cloud/big", models), {
    ok: true,
    target: "",
    reviewers: [
      { focus: "general", modelSelection: { providerId: "local", modelId: "qwen/coder" } },
      { focus: "general", modelSelection: { providerId: "cloud", modelId: "big" } },
    ],
  });
  assert.deepEqual(parseReviewSlashCommand("/review --parallel --models local/qwen/coder,cloud/big", models), {
    ok: false,
    message: "Use --parallel or --models, not both.",
  });
  assert.equal(parseReviewSlashCommand("/review --models cloud/big", models)?.ok, false, "one model is not parallel");
  assert.equal(parseReviewSlashCommand("/review --models cloud/big,cloud/big", models)?.ok, false, "a repeated model");
  assert.equal(parseReviewSlashCommand("/review --models cloud/big,lan/mid,local/qwen/coder,cloud/x", models)?.ok, false);
  assert.deepEqual(parseReviewSlashCommand("/review --models cloud/big,cloud/missing", models), {
    ok: false,
    message: "cloud/missing is not a configured model. Write it as provider/model.",
  });
  assert.equal(formatChangeReviewConsensus({ vote: "revise", accept: 1, revise: 2, reject: 0 }), "Consensus: revise (2 of 3)");
  assert.equal(
    formatChangeReviewConsensus({ vote: "reject", accept: 0, revise: 1, reject: 1 }, [
      { focus: "general", model: { providerId: "a", modelId: "x" }, status: "done", vote: "revise" },
      { focus: "general", model: { providerId: "b", modelId: "y" }, status: "done", vote: "reject" },
      { focus: "general", model: { providerId: "c", modelId: "z" }, status: "failed", error: "not valid" },
    ]),
    "Consensus: reject (1 of 2 votes; 1 reviewer failed)",
  );
  assert.equal(
    describeReviewerResult(1, {
      focus: "security",
      model: { providerId: "cloud", modelId: "big" },
      status: "done",
      vote: "reject",
      findingCount: 1,
      usage: { inputTokens: 1_000, outputTokens: 200, totalTokens: 1_200 },
      costUsd: 0.004,
    }),
    "Reviewer 2 · security · cloud/big · votes reject · 1 finding · 1,200 tokens · <$0.01",
  );
  assert.equal(
    describeReviewerResult(2, { focus: "general", model: { providerId: "lan", modelId: "mid" }, status: "failed", error: "The reviewer's answer was not valid" }),
    "Reviewer 3 · general · lan/mid · failed: The reviewer's answer was not valid",
  );
});

test("the app commands insert their text", () => {
  assert.deepEqual(
    MULTI_AGENT_APP_COMMANDS.map((command) => [command.value, command.insertText]),
    [
      ["boost", "/boost "],
      ["review", "/review "],
      ["moa", "/moa "],
    ],
  );
});

test("/teamwork and /research are gated like /workflow", () => {
  assert.deepEqual([...WORKFLOW_BACKED_COMMAND_NAMES], ["workflow", "teamwork", "research"]);
  assert.equal(isWorkflowCommandText("/teamwork split it"), true);
  assert.equal(isWorkflowCommandText("/research why"), true);
  assert.equal(isWorkflowCommandText("/boost x"), false);
  assert.equal(isWorkflowCommandText("/review"), false);
  const view = {
    providers: [
      {
        providerId: "ollama",
        config: { api: { baseUrl: "http://127.0.0.1:11434/v1" } },
        models: [{ modelId: "small", config: { properties: { promptProfile: "compact" } } }],
      },
    ],
  } as never;
  const selection = { providerId: "ollama", modelId: "small" };
  assert.deepEqual(resolveWorkflowPromptSizeNotice({ text: "/research x", dynamicWorkflowEnabled: true, view, selection }), selection);
  assert.equal(resolveWorkflowPromptSizeNotice({ text: "/research x", dynamicWorkflowEnabled: false, view, selection }), null);
  assert.equal(resolveWorkflowPromptSizeNotice({ text: "/boost x", dynamicWorkflowEnabled: true, view, selection }), null);
});

test("the boost dialog's checks come from the selection and the other field", () => {
  const detection = {
    suggestions: [
      { label: "test", command: "pnpm test", source: "package.json", kind: "test" as const },
      { label: "lint", command: "pnpm lint", source: "package.json", kind: "lint" as const },
    ],
  };
  assert.deepEqual(boostChecksFromSelection(detection, ["pnpm lint"], " make check "), [
    { label: "lint", command: "pnpm lint" },
    { label: "other", command: "make check" },
  ]);
  assert.deepEqual(boostChecksFromSelection(detection, ["pnpm test"], "pnpm test"), [{ label: "test", command: "pnpm test" }]);
  assert.deepEqual(boostChecksFromSelection(null, [], ""), []);
});

test("boost headlines", () => {
  assert.equal(boostChecksHeadline({ checkStatus: "pending" }), "Checks waiting");
  assert.equal(boostChecksHeadline({ checkStatus: "done", checks: [{ label: "t", command: "t", status: "passed" }] }), "All 1 check passed");
  assert.equal(
    boostChecksHeadline({ checkStatus: "done", checks: [{ label: "t", command: "t", status: "passed" }, { label: "l", command: "l", status: "failed" }] }),
    "1 of 2 checks passed",
  );
  assert.equal(boostChecksHeadline({}), null);
  const attempts = [{ attemptId: "1", index: 1, status: "completed" as const }];
  assert.equal(boostReviewHeadline({ attempts }), null);
  assert.equal(boostReviewHeadline({ attempts, boost: { task: "x", checks: [], checkTimeoutSeconds: 300, review: { status: "done", recommendedAttemptId: "1" } } }), "Recommended: attempt 1");
  assert.equal(boostReviewHeadline({ attempts, boost: { task: "x", checks: [], checkTimeoutSeconds: 300, review: { status: "failed", error: "boom" } } }), "Review failed: boom");
});

test("revision review candidates are never stale and skip binary files", () => {
  const diff = {
    headCommit: "abc",
    files: [
      { path: "a.js", kind: "modified" as const, added: 1, removed: 0, patch: "diff --git a/a.js b/a.js\n--- a/a.js\n+++ b/a.js\n@@ -1 +1 @@\n-x\n+y" },
      { path: "logo.png", kind: "added" as const, added: 0, removed: 0, binary: true },
      { path: "old.js", kind: "deleted" as const, added: 0, removed: 3, patch: "diff" },
    ],
  };
  const collection = collectChangeReviewFiles(revisionReviewCandidates(diff));
  assert.deepEqual(collection.files.map((file) => file.path), ["a.js"]);
  assert.deepEqual(collection.skipped, [
    { path: "logo.png", reason: "binary" },
    { path: "old.js", reason: "deleted" },
  ]);
  assert.equal(revisionReviewFingerprint(diff, "a.js"), "revision:abc:a.js");
  assert.equal(getRevisionReviewKey({ workspacePath: "/p", workspaceIdentity: " remote:h:/p ", revision: "" }), "remote:h:/p\u0000revision:(current branch)");
});
