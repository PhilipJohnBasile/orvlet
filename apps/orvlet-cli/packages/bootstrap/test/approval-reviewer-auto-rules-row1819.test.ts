// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/approval-reviewer-auto-rules-row1819.test.ts
// Row 1819 (specs/approval-reviewer.md, "Auto mode rules"): Auto-review refuses a call that matches
// the user's own hard-deny rule, naming the rule, and every auto-mode refusal lands in the local
// "Recent denials" log that Settings reads; the rules reach the reviewer's request.
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { PermissionBrokerRequest, SessionEvent } from "@orvlet/contracts";
import type { ApprovalReviewOutcome } from "@orvlet/core";
import { formatApprovalReviewerDenialReason } from "@orvlet/shared/approval-reviewer";
import { parseReviewerDenialLog } from "@orvlet/shared/approval-reviewer-rules";
import {
  ApprovalReviewerSettingsReader,
  approvalReviewerDenialLogPath,
  startApprovalReview,
} from "../src/orvlet-protocol/approval-reviewer.ts";
import { v4AnswerToPermissionResponse } from "../src/orvlet-protocol/interaction-broker.ts";
import { buildProtocolPermissionOptions } from "../src/permission-options.ts";
import { V4InteractionRegistry, type V4InteractionAnswer } from "../src/orvlet-protocol-v4/interaction-registry.ts";

async function settings(content: object): Promise<ApprovalReviewerSettingsReader> {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-reviewer-rules-"));
  const path = join(dir, "approval-reviewer.json");
  await writeFile(path, JSON.stringify(content));
  return new ApprovalReviewerSettingsReader(path);
}

function request(id: string, command: string): PermissionBrokerRequest {
  return {
    requestId: id,
    sessionId: "sess_1" as PermissionBrokerRequest["sessionId"],
    traceId: "trace_1" as PermissionBrokerRequest["traceId"],
    toolCallId: `call_${id}` as PermissionBrokerRequest["toolCallId"],
    toolName: "Bash",
    input: { command },
    mode: "build" as PermissionBrokerRequest["mode"],
    ruleId: "rule",
    reason: "Tool has side effects and requires approval",
    riskLevel: "high",
    requestedAt: new Date(),
  };
}

function fakeContext(registry: V4InteractionRegistry, review: (request: unknown) => Promise<ApprovalReviewOutcome>) {
  const events: SessionEvent[] = [];
  const requests: unknown[] = [];
  const context = {
    v4Interactions: registry,
    sessions: new Map([
      [
        "sess_1",
        {
          traceContext: { traceId: "trace_1" },
          app: {
            runtime: {
              reviewApprovalRequest: (input: unknown) => {
                requests.push(input);
                return review(input);
              },
              appendEvent: async (event: SessionEvent) => {
                events.push(event);
              },
            },
          },
        },
      ],
    ]),
  };
  return { context: context as never, events, requests };
}

async function waitUntil(predicate: () => boolean | Promise<boolean>, what: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const options = buildProtocolPermissionOptions({ toolName: "Bash", input: { command: "x" } });

test("Auto-review refuses a call matching the user's hard-deny rule, names the rule and logs the denial", async () => {
  const reader = await settings({
    version: 1,
    mode: "auto_review",
    rules: { hardDeny: ["Bash(npm publish*)"], allow: ["Running pnpm test"] },
  });
  const registry = new V4InteractionRegistry();
  const { context, requests } = fakeContext(registry, async () => ({ kind: "escalate", cause: "hard_limit", category: "user_rule" }));
  const handle = startApprovalReview(context, request("perm_1", "npm publish --tag next"), { settingsReader: reader });
  const answers: V4InteractionAnswer[] = [];
  registry.register("perm_1", (answer) => answers.push(answer), { sessionId: "sess_1", kind: "other", ...handle.registration });
  await waitUntil(() => answers.length > 0, "the refusal");
  const denial = answers[0]!.reviewerDenial!;
  assert.equal(denial.risk, "high");
  assert.match(denial.reason, /hard-deny rule “Bash\(npm publish\*\)”/u);
  // The transcript shows the reason: the broker result carries it.
  const response = v4AnswerToPermissionResponse(answers[0]!, options, "Bash");
  assert.equal(response.decision, "deny");
  assert.match(response.reason ?? "", /Denied by auto-review \(high risk\): The call matches your hard-deny rule/u);
  assert.equal(response.reason, formatApprovalReviewerDenialReason(denial));
  // The rules reached the reviewer's request.
  assert.deepEqual((requests[0] as { rules: unknown }).rules, { hardDeny: ["Bash(npm publish*)"], allow: ["Running pnpm test"] });
  // The refusal is in the local log that Settings reads.
  const logPath = approvalReviewerDenialLogPath(reader.path);
  await waitUntil(async () => parseReviewerDenialLog(await readFile(logPath, "utf8").catch(() => undefined)).length === 1, "the log");
  const [entry] = parseReviewerDenialLog(await readFile(logPath, "utf8"));
  assert.equal(entry!.toolName, "Bash");
  assert.equal(entry!.risk, "high");
  assert.equal(entry!.subject, "npm publish --tag next");
  assert.match(entry!.reason, /hard-deny rule/u);
  handle.settle(response);
});

test("a model denial is logged too, newest first; other modes only ask the user", async () => {
  const reader = await settings({ version: 1, mode: "auto_review" });
  const registry = new V4InteractionRegistry();
  const verdict = { decision: "deny" as const, risk: "high" as const, reason: "Deletes the build output." };
  const { context } = fakeContext(registry, async () => ({ kind: "deny", verdict }));
  for (const [id, command] of [["perm_2", "rm -rf dist"], ["perm_3", "rm -rf out"]] as const) {
    const handle = startApprovalReview(context, request(id, command), { settingsReader: reader });
    const answers: V4InteractionAnswer[] = [];
    registry.register(id, (answer) => answers.push(answer), { sessionId: "sess_1", kind: "other", ...handle.registration });
    await waitUntil(() => answers.length > 0, id);
    handle.settle(undefined);
  }
  const logPath = approvalReviewerDenialLogPath(reader.path);
  await waitUntil(async () => parseReviewerDenialLog(await readFile(logPath, "utf8").catch(() => undefined)).length === 2, "two entries");
  assert.deepEqual(
    parseReviewerDenialLog(await readFile(logPath, "utf8")).map((entry) => entry.subject),
    ["rm -rf out", "rm -rf dist"],
  );

  // In Suggest mode a user hard-deny rule is only an escalation: the user decides, nothing is logged.
  const suggest = await settings({ version: 1, mode: "suggest", rules: { hardDeny: ["Bash(npm publish*)"] } });
  const other = new V4InteractionRegistry();
  const { context: suggestContext, events } = fakeContext(other, async () => ({ kind: "escalate", cause: "hard_limit", category: "user_rule" }));
  const handle = startApprovalReview(suggestContext, request("perm_4", "npm publish"), { settingsReader: suggest });
  const answers: V4InteractionAnswer[] = [];
  other.register("perm_4", (answer) => answers.push(answer), { sessionId: "sess_1", kind: "other", ...handle.registration });
  await waitUntil(() => events.length >= 2, "the escalation");
  assert.deepEqual(answers, []);
  assert.equal(await readFile(approvalReviewerDenialLogPath(suggest.path), "utf8").catch(() => ""), "");
  handle.settle(undefined);
});
