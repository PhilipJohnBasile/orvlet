// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/agentLayer.test.ts
// specs/agent-profiles.md (composer menu items and the draft choice) and the English strings of the
// agent layer (session search, profiles, evaluations).
import assert from "node:assert/strict";
import test from "node:test";
import type { AgentSummary } from "@orvlet/shared";
import enUS from "../src/i18n/locales/en-US.js";
import {
  builtInAgentProfileItems,
  customAgentProfileItems,
  isModelConfigured,
} from "../src/v4/composer/agentProfileMenuItems.js";
import {
  readDraftAgentProfileId,
  useDraftAgentProfileStore,
} from "../src/store/draftAgentProfileStore.js";

function agent(overrides: Partial<AgentSummary>): AgentSummary {
  return {
    id: overrides.name ?? "a",
    name: "a",
    description: "",
    systemPrompt: "",
    path: "/x.md",
    scope: "workspace",
    source: "user",
    enabled: true,
    ...overrides,
  };
}

test("built-in items are Default, Reviewer, Planner and Orchestrator; only Planner starts in plan mode", () => {
  const items = builtInAgentProfileItems(({ id }) => enUS[id] ?? id);
  assert.deepEqual(
    items.map((item) => [item.id, item.name, item.planOnStart]),
    [
      ["default", "Default", false],
      ["reviewer", "Reviewer", false],
      ["planner", "Planner", true],
      ["orchestrator", "Orchestrator", false],
    ],
  );
});

test("custom items: enabled user and project Markdown profiles, project wins, sorted", () => {
  const items = customAgentProfileItems([
    agent({ name: "zeta", scope: "user", description: "user zeta" }),
    agent({ name: "docs", scope: "user", description: "user docs" }),
    agent({ name: "docs", scope: "workspace", description: "project docs", permissionMode: "plan" }),
    agent({ name: "off", enabled: false }),
    agent({ name: "general-purpose", source: "built-in", scope: "built-in" }),
    agent({ name: "plug", source: "plugin" }),
  ]);
  assert.deepEqual(
    items.map((item) => [item.id, item.description, item.planOnStart]),
    [
      ["custom:docs", "project docs", true],
      ["custom:zeta", "user zeta", false],
    ],
  );
});

test("a profile model counts as configured only when the view has it", () => {
  const view = {
    providers: [{ providerId: "ollama", models: [{ modelId: "qwen" }] }],
  } as never;
  assert.equal(isModelConfigured(view, { providerId: "ollama", modelId: "qwen" }), true);
  assert.equal(isModelConfigured(view, { providerId: "ollama", modelId: "other" }), false);
  assert.equal(isModelConfigured(null, { providerId: "ollama", modelId: "qwen" }), false);
});

test("the draft choice is per workspace, bumps the revision and resets to Default", () => {
  const store = useDraftAgentProfileStore.getState();
  store.choose("/p", { profileId: "reviewer", profileName: "Reviewer" });
  assert.equal(readDraftAgentProfileId("/p"), "reviewer");
  assert.equal(readDraftAgentProfileId("remote:ssh:h:/p"), undefined);
  const revision = useDraftAgentProfileStore.getState().revisionByWorkspaceKey["/p"];
  store.choose("/p", { profileId: "reviewer", profileName: "Reviewer" });
  assert.equal(useDraftAgentProfileStore.getState().revisionByWorkspaceKey["/p"], revision);
  store.reset("/p");
  assert.equal(readDraftAgentProfileId("/p"), undefined);
  assert.ok((useDraftAgentProfileStore.getState().revisionByWorkspaceKey["/p"] ?? 0) > (revision ?? 0));
  store.choose("/p", { profileId: "default", profileName: "Default" });
  assert.equal(readDraftAgentProfileId("/p"), undefined);
});

test("every agent-layer string is plain English", () => {
  const keys = Object.keys(enUS).filter((key) => key.startsWith("agentLayer."));
  assert.ok(keys.length > 10);
  for (const key of keys) {
    // Printable ASCII plus the typographic characters used across the catalog.
    assert.match(enUS[key] ?? "", /^[\x20-\x7e…’“”—–→×·]*$/u, key);
  }
});

test("evaluations table: one row per case, one column per model, latest result wins", async () => {
  const { buildEvaluationTable, evaluationWorkspaceUnavailableReason, formatEvaluationDuration } =
    await import("../src/settings/evaluationsModel.js");
  const result = (caseName: string, model: string, status: "passed" | "failed", extra = {}) => ({
    caseName,
    caseFile: "evals/x.yaml",
    model,
    status,
    durationMs: 1500,
    inputTokens: null,
    outputTokens: null,
    totalTokens: 10,
    costUsd: null,
    sessionId: null,
    transcriptPath: "/t.jsonl",
    assertions: [{ description: "src/a.js contains \"x\"", passed: status === "passed", detail: "The text was not found." }],
    ...extra,
  });
  const table = buildEvaluationTable({
    runId: "r",
    workspaceKey: "/p",
    status: "finished",
    startedAt: 1,
    finishedAt: 2,
    cases: ["one", "two"],
    models: ["a/x", "b/y"],
    parallel: false,
    passed: 1,
    total: 3,
    error: null,
    results: [result("one", "a/x", "passed"), result("one", "b/y", "failed"), result("two", "a/x", "failed", { error: "boom" })],
  });
  assert.deepEqual(table.models, ["a/x", "b/y"]);
  assert.equal(table.rows[0]?.cells[0]?.failure, null);
  assert.equal(table.rows[0]?.cells[1]?.failure, 'src/a.js contains "x": The text was not found.');
  assert.equal(table.rows[1]?.cells[0]?.failure, "boom");
  assert.equal(table.rows[1]?.cells[1], null);
  assert.equal(formatEvaluationDuration(1500), "1.5 s");
  assert.equal(formatEvaluationDuration(125_000), "2 m 5 s");
  assert.equal(evaluationWorkspaceUnavailableReason({ workspacePath: "/p" }), null);
  assert.equal(evaluationWorkspaceUnavailableReason({ workspacePath: null }), "noProject");
  assert.equal(evaluationWorkspaceUnavailableReason({ workspacePath: "/p", workspacePurpose: "conversation" }), "conversation");
  assert.equal(evaluationWorkspaceUnavailableReason({ workspacePath: "/p", workspaceIdentity: "remote:ssh:h:22:u:/p" }), "remote");
});
