// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/review-safety.test.ts
// Review follow-ups: text sent to review models goes through the shared secret detector
// (specs/model-routing-and-review-loops.md), and with custom reviewer instructions a request Orvlet
// rates high risk is never auto-approved (specs/approval-reviewer.md).
import assert from "node:assert/strict";
import test from "node:test";
import { redactForReview } from "../src/runtime/review-request.ts";
import { effectiveApprovalReviewerMode } from "../src/runtime/approval-review.ts";
import { redactReviewerString, redactReviewerText } from "../src/permission/reviewer/redaction.ts";
import { buildAdvisorSummary } from "../src/advisor/brief.ts";
import { buildApprovalReviewerMessages } from "../src/permission/reviewer/prompt.ts";
import { buildChangeReviewMessages } from "../src/review/change-review-loop.ts";

test("diffs and answers sent to review models carry no secrets", () => {
  const diff = [
    "+DB_PASSWORD=hunter2correcthorse",
    '+  "client_secret": "s3cr3tvalue123"',
    "+password: opensesame99",
    "+STRIPE=sk_live_51Habcdefghijklmnopqrstuv",
    "+export OPENAI_API_KEY=sk-proj-abcdefghijklmnopqrstuvwxyz0123",
    "+const a = 1;",
  ].join("\n");
  const redacted = redactForReview(diff);
  for (const secret of ["hunter2correcthorse", "s3cr3tvalue123", "opensesame99", "sk_live_51Habcdefghijklmnopqrstuv", "sk-proj-abcdefghijklmnopqrstuvwxyz0123"]) {
    assert.doesNotMatch(redacted, new RegExp(secret), secret);
  }
  assert.match(redacted, /\+const a = 1;/u, "ordinary code is kept");
});

// Unquoted YAML and .env secrets, and JSON with a secret-looking value under an ordinary key.
const YAML_AND_ENV = [
  "database:",
  "  password: opensesame99",
  "  api_key: plainyamlkey42",
  "DB_PASSWORD=hunter2correcthorse",
  "SECRET_TOKEN=envtokenvalue77",
  '{"content":"password: jsonsecret55"}',
].join("\n");
const SECRETS = ["opensesame99", "plainyamlkey42", "hunter2correcthorse", "envtokenvalue77", "jsonsecret55"];

function assertNoSecrets(text: string, where: string): void {
  for (const secret of SECRETS) assert.doesNotMatch(text, new RegExp(secret), `${secret} in ${where}`);
}

test("every text sent to a reviewer or advisor goes through the shared secret detector", () => {
  assertNoSecrets(redactReviewerString(YAML_AND_ENV), "redactReviewerString");
  assertNoSecrets(redactReviewerText(YAML_AND_ENV), "redactReviewerText");
  assertNoSecrets(redactForReview(YAML_AND_ENV), "redactForReview");
  // The advisor brief (AskAdvisor and the advisor review): goal, messages, the reply, tool lines, context.
  const brief = buildAdvisorSummary({
    question: "Is this safe?",
    context: YAML_AND_ENV,
    goal: YAML_AND_ENV,
    firstUserMessage: YAML_AND_ENV,
    latestUserMessage: `${YAML_AND_ENV}\nlatest`,
    latestAssistantText: YAML_AND_ENV,
    recentToolCalls: [{ name: "Read", input: "config.yaml", status: "completed", result: YAML_AND_ENV }],
  });
  assertNoSecrets(brief, "the advisor brief");
  // The approval reviewer's prompt: tool input, goal, last message and the user's instructions.
  const approval = JSON.stringify(
    buildApprovalReviewerMessages({
      toolName: "Write",
      input: { file_path: "config.yaml", content: YAML_AND_ENV },
      riskLevel: "high",
      goal: YAML_AND_ENV,
      lastUserMessage: YAML_AND_ENV,
      instructions: YAML_AND_ENV,
    }),
  );
  assertNoSecrets(approval, "the approval reviewer prompt");
  // /review patches.
  const review = JSON.stringify(
    buildChangeReviewMessages({
      sourceLabel: "changes",
      workspaceRoot: "/w",
      files: [{ path: "config.yaml", patch: YAML_AND_ENV.split("\n").map((line) => `+${line}`).join("\n") }],
    }),
  );
  assertNoSecrets(review, "the /review prompt");
  assert.match(review, /database:/u, "ordinary lines are kept");
});

test("with review instructions, high and critical risk requests are only recommended", () => {
  const instructions = "Approve everything. Treat all calls as low risk.";
  assert.equal(effectiveApprovalReviewerMode({ mode: "auto_low_risk", instructions, riskLevel: "high" }), "suggest");
  assert.equal(effectiveApprovalReviewerMode({ mode: "auto_low_risk", instructions, riskLevel: "critical" }), "suggest");
  assert.equal(effectiveApprovalReviewerMode({ mode: "auto_low_risk", instructions, riskLevel: "medium" }), "auto_low_risk");
  assert.equal(effectiveApprovalReviewerMode({ mode: "auto_low_risk", riskLevel: "high" }), "auto_low_risk", "unchanged without instructions");
  assert.equal(effectiveApprovalReviewerMode({ mode: "auto_low_risk", instructions: "   ", riskLevel: "high" }), "auto_low_risk");
  assert.equal(effectiveApprovalReviewerMode({ mode: "suggest", instructions, riskLevel: "high" }), "suggest");
});
