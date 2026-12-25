// specs/personalization.md: the text added to new sessions and the settings schema's tolerance.
import assert from "node:assert/strict";
import test from "node:test";
import { appSettingsSchema, composePersonalizationInstructions } from "@orvlet/shared";
import { createPersonalizationWorkspaceInstructionContributor } from "../src/personalization/personalizationInstructions.js";
import { composeWorkspaceInstructions } from "../src/workspace-instructions/workspaceInstructions.js";

test("nothing is added until the user sets something", () => {
  assert.equal(composePersonalizationInstructions(undefined), undefined);
  assert.equal(composePersonalizationInstructions({ responseStyle: "default", aboutYou: "  " }), undefined);
  assert.equal(composePersonalizationInstructions({ responseStyle: "custom", customInstructions: "" }), undefined);
});

test("about you and each response style", () => {
  const about = composePersonalizationInstructions({ aboutYou: "I'm Sam, a Go developer." });
  assert.match(about ?? "", /About the user[\s\S]*I'm Sam, a Go developer\./);
  assert.match(about ?? "", /never override safety rules, tool approvals/);
  assert.match(composePersonalizationInstructions({ responseStyle: "concise" }) ?? "", /short and direct/);
  assert.match(composePersonalizationInstructions({ responseStyle: "detailed" }) ?? "", /thorough/);
  assert.match(
    composePersonalizationInstructions({ responseStyle: "custom", customInstructions: "Use bullet points." }) ??
      "",
    /Response style requested by the user:\nUse bullet points\./,
  );
});

test("the contributor feeds the workspace instructions hook", async () => {
  const contributor = createPersonalizationWorkspaceInstructionContributor({
    get: async () => ({ personalization: { aboutYou: "Prefers British spelling.", responseStyle: "concise" } }),
  });
  const text = await composeWorkspaceInstructions([contributor], { sessionId: "s", workspacePath: "/p" });
  assert.match(text ?? "", /^## User preferences\n/);
  assert.match(text ?? "", /Prefers British spelling\./);
  const empty = createPersonalizationWorkspaceInstructionContributor({ get: async () => ({}) });
  assert.equal(await composeWorkspaceInstructions([empty], { sessionId: "s", workspacePath: "/p" }), undefined);
});

test("a bad stored field is dropped without invalidating other settings", () => {
  const parsed = appSettingsSchema.parse({
    memoryEnabled: true,
    personalization: { aboutYou: "ok", responseStyle: "shouty", customInstructions: 42 },
  });
  assert.equal(parsed.memoryEnabled, true);
  assert.equal(parsed.personalization?.aboutYou, "ok");
  assert.equal(parsed.personalization?.responseStyle, undefined);
  assert.equal(parsed.personalization?.customInstructions, undefined);
});
