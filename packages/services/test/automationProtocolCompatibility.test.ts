// specs/model-cost-and-budgets.md "Automation budget": a Host sends the automation budget (and the
// event trigger) to an agent only when the agent advertises them, because an agent of an earlier
// build validates automations strictly and would reject the whole automation list.
import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import {
  ORVLET_AGENT_AUTOMATION_EVENT_TRIGGER_KINDS,
  ORVLET_AGENT_LEGACY_AUTOMATION_EVENT_TRIGGER_KINDS,
  orvletAutomationListResultSchema,
  orvletAutomationProtocolSchema,
  orvletProtocolMethods,
  orvletRuntimeCapabilitiesSchema,
} from "@orvlet/shared";
import {
  AUTOMATION_BUDGET_UNCONFIRMED_MESSAGE,
  resolveAutomationProtocolFieldSupport,
  toSupportedAutomationList,
  withSupportedAutomationFields,
} from "../src/orvlet-agent/automationProtocolCompatibility.js";

// The automation schema of agents built before budgets and event triggers: strict, without them.
const olderAgentListSchema = orvletAutomationListResultSchema.extend({
  automations: orvletAutomationProtocolSchema
    .omit({ budget: true, eventTrigger: true })
    .strict()
    .array(),
});

const automation = {
  automationId: "auto_1",
  title: "Nightly",
  cronExpr: "0 3 * * *",
  prompt: "Summarize the day",
  enabled: true,
  lifecycleStatus: "active" as const,
  runCount: 0,
  recurring: true,
  budget: { tokenBudget: 200_000, costBudgetUsd: 2.5 },
  eventTrigger: { kind: "file-changed" as const, glob: "src/**" },
};

function fakeAgent(capabilities: Record<string, unknown> | "never") {
  let calls = 0;
  return {
    get calls() {
      return calls;
    },
    request: async <T>(
      method: string,
      _params: unknown,
      schema: { parse(value: unknown): T },
      options?: { signal?: AbortSignal },
    ): Promise<T> => {
      calls += 1;
      assert.equal(method, orvletProtocolMethods.runtimeCapabilities);
      assert.equal(schema, orvletRuntimeCapabilitiesSchema);
      if (capabilities === "never") {
        return await new Promise<T>((_resolve, reject) => {
          options?.signal?.addEventListener("abort", () => reject(options.signal?.reason), {
            once: true,
          });
        });
      }
      return schema.parse(capabilities);
    },
  };
}

test("an agent of an earlier build gets automations without the fields it rejects", async () => {
  // Without the capability check the older agent rejects the list.
  assert.equal(olderAgentListSchema.safeParse({ automations: [automation] }).success, false);

  const agent = fakeAgent({ independentPlanState: true, temporarySessions: true });
  const support = await resolveAutomationProtocolFieldSupport(agent);
  assert.deepEqual(support, { budget: false, eventTrigger: false });
  const sent = withSupportedAutomationFields(automation, support);
  assert.equal("budget" in sent, false);
  assert.equal("eventTrigger" in sent, false);
  assert.equal(olderAgentListSchema.safeParse({ automations: [sent] }).success, true);
  // The answer is cached per agent connection.
  await resolveAutomationProtocolFieldSupport(agent);
  assert.equal(agent.calls, 1);
});

test("an agent that advertises the fields receives them", async () => {
  const agent = fakeAgent({ automationBudget: true, automationEventTrigger: true });
  const support = await resolveAutomationProtocolFieldSupport(agent);
  const sent = withSupportedAutomationFields(automation, support);
  assert.deepEqual(sent.budget, automation.budget);
  assert.deepEqual(sent.eventTrigger, automation.eventTrigger);
  const parsed = orvletAutomationListResultSchema.parse({ automations: [sent] });
  assert.deepEqual(parsed.automations[0]?.budget, automation.budget);

  const budgetOnly = await resolveAutomationProtocolFieldSupport(
    fakeAgent({ automationBudget: true }),
  );
  const partial = withSupportedAutomationFields(automation, budgetOnly);
  assert.deepEqual(partial.budget, automation.budget);
  assert.equal("eventTrigger" in partial, false);
});

test("an agent that does not answer the probe in time gets the older form and is asked again", async () => {
  const agent = fakeAgent("never");
  let failures = 0;
  const started = Date.now();
  const support = await resolveAutomationProtocolFieldSupport(agent, {
    timeoutMs: 50,
    onProbeFailed: () => (failures += 1),
  });
  assert.ok(Date.now() - started < 1_000, "the probe gave up promptly");
  assert.deepEqual(support, { budget: false, eventTrigger: false });
  assert.equal(failures, 1);
  await resolveAutomationProtocolFieldSupport(agent, { timeoutMs: 50 });
  assert.equal(agent.calls, 2, "a failed probe is not cached");
});

test("an unconfirmed agent never receives budgeted automations with the budget silently dropped", async () => {
  const unconfirmed = await resolveAutomationProtocolFieldSupport(fakeAgent("never"), {
    timeoutMs: 20,
  });
  assert.throws(
    () => toSupportedAutomationList([automation], unconfirmed),
    new RegExp(AUTOMATION_BUDGET_UNCONFIRMED_MESSAGE.slice(0, 40)),
  );
  // Automations without a budget are still listed in the older form.
  const { budget: _budget, ...unbudgeted } = automation;
  const sent = toSupportedAutomationList([unbudgeted], unconfirmed);
  assert.equal("eventTrigger" in sent[0]!, false);
  // An agent that answered without budget support gets the older form as before.
  const older = await resolveAutomationProtocolFieldSupport(fakeAgent({}));
  assert.equal("budget" in toSupportedAutomationList([automation], older)[0]!, false);
});

test("this agent tolerates automation fields from a newer Host and automations without budgets", () => {
  const fromNewerHost = orvletAutomationListResultSchema.parse({
    automations: [{ ...automation, fieldFromTheFuture: { anything: true } }],
  });
  assert.equal("fieldFromTheFuture" in fromNewerHost.automations[0]!, false);
  assert.deepEqual(fromNewerHost.automations[0]?.budget, automation.budget);

  const { budget: _budget, eventTrigger: _eventTrigger, ...fromOlderHost } = automation;
  const parsed = orvletAutomationListResultSchema.parse({ automations: [fromOlderHost] });
  assert.equal(parsed.automations[0]?.budget, undefined);
});

// Row 409: a trigger kind the agent's strict schema does not know must not fail the whole list (the
// runtime reads the list for the run budget at every automation run's first model request).
test("a trigger kind the agent does not accept is left out; the automation and its budget are still sent", async () => {
  const github = {
    ...automation,
    eventTrigger: { kind: "github-pull-request-webhook" as const, repository: "octocat/Hello-World", includeUpdates: false, includeDrafts: false },
  };
  const mail = {
    ...automation,
    automationId: "auto_mail",
    eventTrigger: { kind: "mail-message" as const, senderContains: "", subjectContains: "invoice", pollSeconds: 120 },
  };
  // An agent from before `automationEventTriggerKinds`: the legacy kinds only.
  const legacySchema = orvletAutomationListResultSchema.extend({
    automations: orvletAutomationProtocolSchema
      .extend({
        eventTrigger: orvletAutomationProtocolSchema.shape.eventTrigger
          .unwrap()
          .extend({ kind: z.enum(ORVLET_AGENT_LEGACY_AUTOMATION_EVENT_TRIGGER_KINDS) })
          .omit({ repository: true })
          .strict()
          .optional(),
      })
      .array(),
  });
  assert.equal(legacySchema.safeParse({ automations: [github] }).success, false, "unfiltered, the legacy agent rejects the list");
  const legacy = await resolveAutomationProtocolFieldSupport(fakeAgent({ automationBudget: true, automationEventTrigger: true }));
  const legacyList = toSupportedAutomationList([automation, github, mail], legacy);
  assert.deepEqual(legacyList.map((item) => item.eventTrigger?.kind), ["file-changed", undefined, undefined]);
  assert.deepEqual(legacyList.map((item) => item.budget), [automation.budget, automation.budget, automation.budget]);
  assert.equal(legacySchema.safeParse({ automations: legacyList }).success, true);

  // This build's agent advertises its kinds and receives the GitHub webhook trigger (no secret ID).
  assert.ok(ORVLET_AGENT_AUTOMATION_EVENT_TRIGGER_KINDS.includes("github-pull-request-webhook"));
  const current = await resolveAutomationProtocolFieldSupport(fakeAgent({
    automationBudget: true,
    automationEventTrigger: true,
    automationEventTriggerKinds: [...ORVLET_AGENT_AUTOMATION_EVENT_TRIGGER_KINDS],
  }));
  const currentList = toSupportedAutomationList([automation, github, mail], current);
  assert.deepEqual(currentList.map((item) => item.eventTrigger?.kind), ["file-changed", "github-pull-request-webhook", undefined]);
  const parsed = orvletAutomationListResultSchema.parse({ automations: currentList });
  assert.deepEqual(parsed.automations[1]?.eventTrigger, github.eventTrigger);
  assert.deepEqual(parsed.automations[1]?.budget, automation.budget);
  // Unfiltered, the mail trigger (not an agent kind) would fail the whole answer.
  assert.equal(orvletAutomationListResultSchema.safeParse({ automations: [mail] }).success, false);
});
