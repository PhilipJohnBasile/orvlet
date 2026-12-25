// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/agentProfilePermission.test.ts
// specs/agent-profiles.md "Default permission mode": a profile never grants more permission than the
// user chose; Full access only through the explicit confirmation; project profiles only lower.
import assert from "node:assert/strict";
import test from "node:test";
import type { AgentSummary } from "@orvlet/shared";
import {
  customAgentProfileItems,
  modelOffersReasoningLevel,
} from "../src/v4/composer/agentProfileMenuItems.js";
import { resolveProfilePermissionDecision } from "../src/v4/composer/profilePermission.js";

test("a user profile applies Ask and Edit, and Full access only through confirmation", () => {
  assert.deepEqual(
    resolveProfilePermissionDecision({ currentMode: "build", defaultPermissionMode: "edit", scope: "user" }),
    { kind: "apply", mode: "edit" },
  );
  assert.deepEqual(
    resolveProfilePermissionDecision({ currentMode: "edit", defaultPermissionMode: "ask", scope: "user" }),
    { kind: "apply", mode: "build" },
  );
  for (const currentMode of ["build", "edit", undefined]) {
    assert.deepEqual(
      resolveProfilePermissionDecision({ currentMode, defaultPermissionMode: "full", scope: "user" }),
      { kind: "confirmFullAccess" },
      `from ${currentMode}`,
    );
  }
});

test("no decision is ever an automatic switch to Full access", () => {
  for (const scope of ["user", "workspace", "built-in"] as const) {
    for (const currentMode of ["build", "edit", "yolo", "plan", undefined]) {
      for (const defaultPermissionMode of ["ask", "edit", "full", undefined] as const) {
        const decision = resolveProfilePermissionDecision({ currentMode, defaultPermissionMode, scope });
        assert.equal(decision.kind === "apply" && (decision.mode as string) === "yolo", false);
      }
    }
  }
});

test("a project profile may lower the mode but never raise it", () => {
  assert.deepEqual(
    resolveProfilePermissionDecision({ currentMode: "edit", defaultPermissionMode: "ask", scope: "workspace" }),
    { kind: "apply", mode: "build" },
  );
  assert.deepEqual(
    resolveProfilePermissionDecision({ currentMode: "build", defaultPermissionMode: "edit", scope: "workspace" }),
    { kind: "ignoredRaise", mode: "edit" },
  );
  assert.deepEqual(
    resolveProfilePermissionDecision({ currentMode: "edit", defaultPermissionMode: "full", scope: "workspace" }),
    { kind: "ignoredRaise", mode: "yolo" },
  );
  // Leaving Full access for a lower mode is always allowed.
  assert.deepEqual(
    resolveProfilePermissionDecision({ currentMode: "yolo", defaultPermissionMode: "edit", scope: "workspace" }),
    { kind: "apply", mode: "edit" },
  );
});

test("no declared default or the same mode changes nothing", () => {
  assert.deepEqual(
    resolveProfilePermissionDecision({ currentMode: "edit", defaultPermissionMode: undefined, scope: "user" }),
    { kind: "none" },
  );
  assert.deepEqual(
    resolveProfilePermissionDecision({ currentMode: "yolo", defaultPermissionMode: "full", scope: "user" }),
    { kind: "none" },
  );
  assert.deepEqual(
    resolveProfilePermissionDecision({ currentMode: undefined, defaultPermissionMode: "ask", scope: "user" }),
    { kind: "none" },
  );
});

function agent(overrides: Partial<AgentSummary>): AgentSummary {
  return {
    id: overrides.name ?? "a",
    name: "a",
    description: "d",
    systemPrompt: "",
    path: "/x.md",
    scope: "user",
    source: "user",
    enabled: true,
    ...overrides,
  };
}

test("menu items carry scope, reasoning effort, prompt size and permission default", () => {
  const items = customAgentProfileItems([
    agent({
      name: "cheap-docs",
      modelSelection: { providerId: "local", modelId: "small", options: { reasoningLevel: "low" } },
      promptProfile: "compact",
      defaultPermissionMode: "edit",
    }),
    agent({ name: "repo-profile", scope: "workspace", defaultPermissionMode: "full" }),
    agent({ name: "plugin", source: "plugin" }),
  ]);
  assert.deepEqual(
    items.map((item) => [item.id, item.scope, item.promptProfile, item.defaultPermissionMode]),
    [
      ["custom:cheap-docs", "user", "compact", "edit"],
      ["custom:repo-profile", "workspace", undefined, "full"],
    ],
  );
  assert.equal(items[0]!.modelSelection?.options?.reasoningLevel, "low");
  const view = {
    revision: 1,
    providers: [
      {
        providerId: "local",
        config: {},
        models: [
          { modelId: "small", config: { optionSpecs: { reasoningLevel: { values: ["low", "high"] } } } },
        ],
      },
    ],
  } as never;
  assert.equal(modelOffersReasoningLevel(view, items[0]!.modelSelection!, "low"), true);
  assert.equal(modelOffersReasoningLevel(view, items[0]!.modelSelection!, "max"), false);
});
