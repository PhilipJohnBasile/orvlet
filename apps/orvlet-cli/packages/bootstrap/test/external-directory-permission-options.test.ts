// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/external-directory-permission-options.test.ts
// The outside-the-project ask (specs/tool-approvals.md, "Files outside the project") offers Allow
// once, "Allow <folder> for this task" (in-memory grants only), "Allow <folder> for this project"
// (a stored ExternalDirectory rule) and Deny, and never Full access.
import assert from "node:assert/strict";
import test from "node:test";
import {
  EXTERNAL_DIRECTORY_TASK_OPTION_ID,
  buildProtocolPermissionOptions,
} from "../src/permission-options.ts";
import { v4AnswerToPermissionResponse } from "../src/orvlet-protocol/interaction-broker.ts";
import { answerToResult } from "../src/acp/permission-bridge.ts";

const suggested = [
  {
    type: "addRules" as const,
    behavior: "allow" as const,
    rules: [{ toolName: "ExternalDirectory", ruleContent: "/Users/me/shared/lib" }],
  },
];

function options() {
  return buildProtocolPermissionOptions({
    toolName: "Read",
    input: { file_path: "/Users/me/shared/lib/b.ts" },
    optionsPolicy: "external-directory",
    suggestedPermissionUpdates: suggested,
  });
}

test("options name the folder for the task and for the project", () => {
  const built = options();
  assert.deepEqual(
    built.map((option) => option.name),
    [
      "Allow once",
      "Allow /Users/me/shared/lib for this task",
      "Allow /Users/me/shared/lib for this project",
      "Deny",
    ],
  );
  assert.equal(built[1]!.optionId, EXTERNAL_DIRECTORY_TASK_OPTION_ID);
  assert.deepEqual(built[2]!.response.permissionUpdates, suggested);
  assert.equal(built.some((option) => /full access/i.test(option.name)), false);
});

test("the task choice becomes in-memory grants, never stored rules (v4 and ACP)", () => {
  const built = options();
  const v4 = v4AnswerToPermissionResponse({ optionId: EXTERNAL_DIRECTORY_TASK_OPTION_ID } as never, built, "Read");
  assert.equal(v4.decision, "allow");
  assert.equal(v4.permissionUpdates, undefined);
  assert.deepEqual(v4.sessionPermissionUpdates, suggested);
  const project = v4AnswerToPermissionResponse({ optionId: "allowAlways" } as never, built, "Read");
  assert.deepEqual(project.permissionUpdates, suggested);
  assert.equal(project.sessionPermissionUpdates, undefined);
  const acp = answerToResult(
    { outcome: { outcome: "selected", optionId: EXTERNAL_DIRECTORY_TASK_OPTION_ID } },
    built,
    { toolName: "Read", input: {}, optionsPolicy: "external-directory" },
  );
  assert.equal(acp.decision, "allow");
  assert.equal(acp.permissionUpdates, undefined);
  assert.deepEqual(acp.sessionPermissionUpdates, suggested);
});
