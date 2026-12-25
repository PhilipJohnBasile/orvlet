// Row 409 (specs/github-webhook-review-trigger.md, specs/model-cost-and-budgets.md "Automation
// budget"): the runtime reads `automation/list` at an automation run's first model request to find
// the run budget. A GitHub pull-request webhook automation must parse on the agent side, or every
// automation run in that project stops with "the automation's budget could not be read".
import assert from "node:assert/strict";
import test from "node:test";
import { CronAutomationSchema, CronListOutputSchema } from "@orvlet/contracts";
import {
  agentVisibleAutomationEventTrigger,
  ORVLET_AGENT_AUTOMATION_EVENT_TRIGGER_KINDS,
  orvletProtocolMethods,
} from "@orvlet/shared";
import { createProtocolAutomationPort } from "../src/orvlet-protocol/automation-port.js";

const webhookTrigger = agentVisibleAutomationEventTrigger({
  kind: "github-pull-request-webhook",
  repository: "octocat/Hello-World",
  includeUpdates: false,
  includeDrafts: false,
  secretId: "5f0c5d2e-9a43-4a6b-8d6e-1b2c3d4e5f60",
});

const hostAutomation = {
  automationId: "automation-row409",
  title: "Row 409 GitHub review",
  cronExpr: "",
  prompt: "Review the pull request.",
  enabled: true,
  lifecycleStatus: "active",
  runCount: 0,
  recurring: true,
  mode: "build",
  budget: { tokenBudget: 200_000 },
  eventTrigger: webhookTrigger,
};

test("the agent's CronList contract accepts exactly the trigger kinds the agent advertises", () => {
  const kinds = CronAutomationSchema.shape.eventTrigger.unwrap().shape.kind.options;
  assert.deepEqual([...kinds].sort(), [...ORVLET_AGENT_AUTOMATION_EVENT_TRIGGER_KINDS].sort());
});

test("automation/list with a GitHub webhook automation parses on the agent and keeps the budget", async () => {
  assert.deepEqual(webhookTrigger, { kind: "github-pull-request-webhook", repository: "octocat/Hello-World", includeUpdates: false, includeDrafts: false });
  const requests: string[] = [];
  const context = {
    requestClient: async (method: string, _params: unknown, schema: { parse(value: unknown): unknown }) => {
      requests.push(method);
      return schema.parse({ automations: [hostAutomation] });
    },
  };
  const port = createProtocolAutomationPort(context as unknown as Parameters<typeof createProtocolAutomationPort>[0]);
  const automations = await port.list();
  assert.deepEqual(requests, [orvletProtocolMethods.automationList]);
  assert.equal(automations.length, 1);
  assert.deepEqual(automations[0]?.budget, { tokenBudget: 200_000 });
  assert.deepEqual(automations[0]?.eventTrigger, webhookTrigger);
  assert.equal(JSON.stringify(automations).includes("secretId"), false);
  // The CronList tool's output contract accepts it too.
  assert.equal(CronListOutputSchema.safeParse({ automations }).success, true);
});
