// Ledger row 1983 (specs/harness-tool-profile-row1983.md): the bash-only tool profile, its schema and
// its default for small local models.
import assert from "node:assert/strict";
import test from "node:test";
import { selectPromptProfileTools } from "../apps/orvlet-cli/packages/core/src/tool/prompt-profile-tools.ts";
import { registerBuiltInTools } from "../apps/orvlet-cli/packages/core/src/tool/handlers/index.ts";
import { projectToolModelContract } from "../apps/orvlet-cli/packages/core/src/tool/model-contract.ts";
import { orderProviderVisibleToolContracts } from "../apps/orvlet-cli/packages/core/src/tool/provider-visible-order.ts";
import { ToolRegistryImpl } from "../apps/orvlet-cli/packages/core/src/tool/registry.ts";
import { estimateTokens } from "../apps/orvlet-cli/packages/core/src/context/utils.ts";
import {
  defaultToolProfileForDiscoveredModel,
  modelPropertiesDataSchema,
  toolProfileSchema,
  usesBashOnlyToolProfile,
} from "../packages/shared/src/model-config.ts";

function builtInTools() {
  const registry = new ToolRegistryImpl();
  registerBuiltInTools(registry, {
    includeAgent: true,
    includeSkill: true,
    includeDynamicWorkflow: true,
    includeRunCode: true,
    silentDuplicateWarnings: true,
    debug: {} as never,
    includeAnswerCard: true,
  } as never);
  return orderProviderVisibleToolContracts(
    registry.toContracts().map((contract) => projectToolModelContract(contract, registry.get(contract.name), {})),
  );
}

test("bash-only offers Bash alone, with planning off, whatever the prompt size", () => {
  const all = builtInTools();
  for (const profile of ["full", "compact", "minimal", undefined] as const) {
    const names = selectPromptProfileTools(all, { profile, planEnabled: true, bashOnlyToolProfile: true, offerHashlineEdit: true }).map((tool) => tool.name);
    assert.deepEqual(names, ["Bash"], String(profile));
  }
  const bash = selectPromptProfileTools(all, { profile: "full", planEnabled: false, bashOnlyToolProfile: true })[0];
  assert.deepEqual(bash, all.find((tool) => tool.name === "Bash"), "Bash keeps its built-in contract");
  const named = selectPromptProfileTools(all, { profile: "full", planEnabled: false, bashOnlyToolProfile: true, explicitTools: new Set(["Read"]) });
  assert.deepEqual(named.map((tool) => tool.name).sort(), ["Bash", "Read"], "an owner's explicit tools stay");
});

test("schema cost per profile", () => {
  const all = builtInTools();
  const cost = (selection: Parameters<typeof selectPromptProfileTools>[1]) =>
    estimateTokens(JSON.stringify(selectPromptProfileTools(all, selection)));
  const full = cost({ profile: "full", planEnabled: false });
  const coding = cost({ profile: "full", planEnabled: false, codingAgentToolProfile: true });
  const bash = cost({ profile: "full", planEnabled: false, bashOnlyToolProfile: true });
  console.log(`row1983 tool-schema tokens: all=${full} coding-agent=${coding} bash-only=${bash}`);
  assert.ok(bash < coding && coding < full);
});

test("schema accepts bash-only and the default targets small local models only", () => {
  assert.equal(toolProfileSchema.safeParse("bash-only").success, true);
  assert.equal(toolProfileSchema.safeParse("shell").success, false);
  assert.equal(modelPropertiesDataSchema.safeParse({ toolProfile: "bash-only" }).success, true);
  assert.equal(usesBashOnlyToolProfile({ toolProfile: "bash-only" }), true);
  assert.equal(usesBashOnlyToolProfile({ toolProfile: "all" }), false);
  assert.equal(defaultToolProfileForDiscoveredModel({ localEndpoint: true, contextWindow: 4096 }), "bash-only");
  assert.equal(defaultToolProfileForDiscoveredModel({ localEndpoint: true, contextWindow: 16384 }), undefined);
  assert.equal(defaultToolProfileForDiscoveredModel({ localEndpoint: false, contextWindow: 4096 }), undefined);
  assert.equal(defaultToolProfileForDiscoveredModel({ localEndpoint: true }), undefined);
});
