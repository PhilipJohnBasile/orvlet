// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/review-feedback-broker.test.ts
// Broker side of the review features: an "Always allow" answer forwards exactly the displayed
// rule pattern (specs/tool-approvals.md, "Editable approval scope"); the artifact review options
// and "Request changes" text (specs/review-feedback.md); edited plans on approval and revision
// (specs/plan-approval.md); the scope preview op; /codesearch; and the /grill-me command assets.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { v4AnswerToPermissionResponse } from "../src/orvlet-protocol/interaction-broker.ts";
import { buildProtocolPermissionOptions } from "../src/permission-options.ts";
import { planApprovalResponseToBrokerResult } from "../src/orvlet-protocol/plan-approval-response.ts";
import { previewApprovalScopeOp } from "../src/orvlet-protocol/permission-rules.ts";
import { codeSearchOp } from "../src/orvlet-protocol/code-search.ts";
import { OFFICIAL_PLUGIN_DEFINITIONS } from "../src/app/official-plugin-definitions.ts";

const bashOptions = buildProtocolPermissionOptions({ toolName: "Bash", input: { command: "npm test -- foo" } });
const workspace = { workspacePath: "/repo", workspaceKey: "/repo" };

test("an Always allow answer forwards the edited pattern, and only that", () => {
  const edited = v4AnswerToPermissionResponse(
    { optionId: "allowAlways", content: { approvalScope: { ruleContent: "npm test *" } } },
    bashOptions,
    "Bash",
  );
  assert.equal(edited.decision, "allow");
  assert.deepEqual(edited.approvalScope, { ruleContent: "npm test *" });
  // The default rule is still there; the core replaces it only after validating the pattern.
  assert.ok(edited.permissionUpdates?.length);
  const exact = v4AnswerToPermissionResponse(
    { optionId: "allow_project", content: { approvalScope: { ruleContent: "npm *" } } },
    bashOptions,
    "Bash",
  );
  assert.deepEqual(exact.approvalScope, { ruleContent: "npm *" });
  for (const answer of [
    { optionId: "allowOnce", content: { approvalScope: { ruleContent: "npm *" } } },
    { optionId: "deny", content: { approvalScope: { ruleContent: "npm *" } } },
    { optionId: "allowAlways", content: { approvalScope: { ruleContent: 42 } } },
    { optionId: "allowAlways" },
  ]) {
    assert.equal(v4AnswerToPermissionResponse(answer, bashOptions, "Bash").approvalScope, undefined, JSON.stringify(answer));
  }
});

test("the artifact review offers Continue and Don't continue, never always or Full access", () => {
  const options = buildProtocolPermissionOptions({ toolName: "ArtifactReview", input: {}, optionsPolicy: "artifact-review" });
  assert.deepEqual(
    options.map((option) => [option.kind, option.name]),
    [
      ["allow_once", "Continue"],
      ["deny", "Don't continue"],
    ],
  );
  const changes = v4AnswerToPermissionResponse({ optionId: "deny", freeText: "Use a table" }, options, "ArtifactReview");
  assert.deepEqual(changes, { decision: "deny", reason: "Changes requested", artifactReviewFeedback: "Use a table" });
  const stop = v4AnswerToPermissionResponse({ optionId: "deny" }, options, "ArtifactReview");
  assert.equal(stop.decision, "deny");
  assert.equal(stop.artifactReviewFeedback, undefined);
  assert.equal(v4AnswerToPermissionResponse({ optionId: "allowOnce" }, options, "ArtifactReview").decision, "allow");
});

test("an approved edited plan replaces the plan; the model cannot claim edits or comments", () => {
  const input = { plan: "- [ ] Parse\n- [ ] Test" };
  const editedPlan = "- [ ] Parse\n- [ ] Add fixtures\n- [ ] Test";
  const edited = planApprovalResponseToBrokerResult(input, { action: "accept", content: { answer: "approve", editedPlan } });
  assert.equal(edited.decision, "modify");
  assert.deepEqual(edited.modifiedInput, { plan: editedPlan, planEditedByUser: true });
  const claimed = planApprovalResponseToBrokerResult(
    { ...input, planEditedByUser: true, approvalComments: [{ blockIndex: 0, blockExcerpt: "x", comment: "y" }] },
    { action: "accept", content: { answer: "approve" } },
  );
  assert.equal(claimed.decision, "modify");
  assert.deepEqual(claimed.modifiedInput, input, "model-supplied claims are stripped");
  const tooLong = planApprovalResponseToBrokerResult(input, {
    action: "accept",
    content: { answer: "approve", editedPlan: "x".repeat(20_001) },
  });
  assert.equal(tooLong.decision, "allow", "an invalid edited plan is ignored; the answer still counts");
  const revise = planApprovalResponseToBrokerResult(input, { action: "accept", content: { answer: "revise", editedPlan } });
  assert.equal(revise.decision, "deny");
  assert.equal(revise.reasonSource, "plan_approval_feedback");
  assert.match(revise.reason ?? "", /I edited the plan's steps to:\n- \[ \] Parse\n- \[ \] Add fixtures\n- \[ \] Test/);
});

test("the scope preview op uses the runtime matcher and never stores anything", () => {
  const preview = previewApprovalScopeOp({
    workspace,
    toolName: "Bash",
    input: { command: "npm test -- foo" },
    ruleContent: "npm test *",
    riskLevel: "high",
    recentInputs: [{ command: "npm test -- bar" }, { command: "npm run build" }],
  });
  assert.equal(preview.valid, true);
  assert.equal(preview.matchesCurrent, true);
  assert.deepEqual(preview.recentMatches, [true, false]);
  assert.ok(preview.presets.includes("npm test *"));
  const secret = previewApprovalScopeOp({
    workspace,
    toolName: "Read",
    input: { file_path: "/repo/.env" },
    ruleContent: "/repo/*",
    optionsPolicy: "secret-read",
  });
  assert.equal(secret.editable, false);
  assert.equal(secret.valid, false);
});

test("/codesearch returns matching lines and leaves secret files out", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-codesearch-")));
  try {
    await mkdir(join(root, "src"));
    await writeFile(join(root, "src", "a.ts"), "export const alpha = 1;\nconst beta = alpha + 1;\n");
    await writeFile(join(root, ".env"), "ALPHA_TOKEN=secret\n");
    const result = await codeSearchOp({ workspace: { workspacePath: root, workspaceKey: root }, pattern: "alpha", ignoreCase: true });
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.deepEqual(
      result.matches.map((match) => `${match.path}:${match.line}`).sort(),
      ["src/a.ts:1", "src/a.ts:2"],
    );
    assert.ok(!JSON.stringify(result.matches).includes("secret"), "the .env line is never returned");
    const literal = await codeSearchOp({ workspace: { workspacePath: root, workspaceKey: root }, pattern: "alpha + 1", literal: true });
    assert.equal(literal.ok && literal.matches.length, 1);
    const invalid = await codeSearchOp({ workspace: { workspacePath: root, workspaceKey: root }, pattern: "(" });
    assert.equal(invalid.ok, false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("/grill-me ships in every guide plugin asset list", async () => {
  const cliRoot = join(dirname(fileURLToPath(import.meta.url)), "../../..");
  const repoRoot = join(cliRoot, "../..");
  const command = await readFile(join(cliRoot, "packages/orvlet-guide-plugin/commands/grill-me.md"), "utf8");
  assert.match(command, /AskUserQuestion/);
  assert.match(command, /ExitPlanMode/);
  const guide = OFFICIAL_PLUGIN_DEFINITIONS.find((definition) => definition.name === "orvlet-guide")!;
  assert.ok(guide.requiredSeedPaths?.includes("commands/grill-me.md"));
  for (const file of [
    "packages/desktop/scripts/prepare-agent-node-bundle.mjs",
    "apps/orvlet-cli/packages/cli/scripts/sea-official-plugin-assets.mjs",
    "packages/server/src/remote/orvletAgentOfficialPluginAssets.ts",
  ]) {
    assert.match(await readFile(join(repoRoot, file), "utf8"), /commands\/grill-me\.md/, file);
  }
  const manifest = JSON.parse(await readFile(join(cliRoot, "packages/orvlet-guide-plugin/.orvlet-plugin/plugin.json"), "utf8"));
  assert.equal(manifest.version, guide.version, "manifest and definition versions match");
});
