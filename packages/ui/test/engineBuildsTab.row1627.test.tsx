// Row 1627 (specs/agent-built-inference-engines.md, "Local Host service, window and agent tool"):
// Model library → Engine builds with the Host facade mocked at the ServiceProvider boundary. Mounting
// only lists runs; Create run sends the project's trimmed identity; the agent's candidate shows its
// author; Select appears only on a sealed candidate.
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/engineBuildsTab.row1627.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";

Object.assign(globalThis, { React, localStorage: testDom.window.localStorage });
const { EngineBuildsTab } = await import("../src/settings/model-library/EngineBuildsTab.js");
const { PlatformProvider } = await import("../src/hooks/usePlatform.js");
const { ServiceProvider } = await import("../src/hooks/useServices.js");
const { OrvletIntlProvider } = await import("../src/i18n/IntlProvider.js");

const RUN = {
  runId: "run-abc",
  createdAt: "2026-10-20T00:00:00.000Z",
  status: "active",
  modelPath: "/models/qwen",
  checkpointDigest: "a".repeat(64),
  engineSha256: "b".repeat(64),
  chip: "Test chip",
  decodeCeilingTokensPerSecond: 1000,
  workloads: [{ id: "short-answer", prompt: "p", maxTokens: 48, repetitions: 3 }],
  budgets: { maxCandidates: 4, maxAttempts: 12, attemptsUsed: 2 },
  segments: [{ index: 0, reason: "Run created by the user." }],
  candidates: [
    { candidateId: "baseline", kind: "baseline", author: "user", rationale: "Baseline.", profile: { contextTokens: 4096 }, segment: 0, attempt: "passed", eligible: true, sealed: true, packageDigest: "c".repeat(64) },
    { candidateId: "candidate-1", kind: "candidate", author: "agent:orvlet.fixture-model", rationale: "Compiled graphs.", profile: { compiledGraphs: true }, segment: 0, attempt: "passed", eligible: true },
  ],
};

test("Engine builds lists runs on mount, creates a run for the project and offers Select only on sealed candidates", async () => {
  const requests: Array<Record<string, unknown>> = [];
  const service = {
    async handle(request: Record<string, unknown>) {
      requests.push(request);
      if (request.op === "listRuns") return { op: "listRuns", available: true, runs: requests.length > 1 ? [{ runId: "run-abc", createdAt: RUN.createdAt, modelPath: RUN.modelPath, status: "active", candidates: 2 }] : [] };
      return { op: request.op, run: RUN };
    },
  };
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        <PlatformProvider platform={{ selectDirectory: async () => null } as never}>
          <ServiceProvider services={{ engineBuildHostService: service } as never}>
            <OrvletIntlProvider>
              <EngineBuildsTab workspacePath="/work/project" workspaceIdentity="  local:project  " />
            </OrvletIntlProvider>
          </ServiceProvider>
        </PlatformProvider>,
      );
    });
    assert.deepEqual(requests, [{ op: "listRuns" }], "mounting only lists runs");
    assert.ok(container.querySelector('[data-testid="engine-builds-empty"]'));
    const input = container.querySelector<HTMLInputElement>('input[aria-label="Engine build checkpoint folder"]')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(testDom.window.HTMLInputElement.prototype, "value")!.set!;
      setter.call(input, "/models/qwen");
      input.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
    });
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="engine-build-create"]')!.click());
    assert.deepEqual(requests[1], { op: "createRun", workspacePath: "/work/project", workspaceIdentity: "local:project", modelPath: "/models/qwen", contextTokens: 4096 });
    const rows = [...container.querySelectorAll<HTMLElement>('[data-testid="engine-build-candidate"]')];
    assert.equal(rows.length, 2);
    const agentRow = rows.find((row) => row.dataset.candidateId === "candidate-1")!;
    assert.equal(agentRow.querySelector('[data-testid="engine-build-candidate-author"]')?.textContent, "agent:orvlet.fixture-model");
    assert.equal(agentRow.querySelector('[data-testid="engine-build-select"]'), null, "an unsealed candidate cannot be selected");
    assert.ok(agentRow.querySelector('[data-testid="engine-build-seal"]'));
    const baselineRow = rows.find((row) => row.dataset.candidateId === "baseline")!;
    await act(async () => baselineRow.querySelector<HTMLButtonElement>('[data-testid="engine-build-select"]')!.click());
    assert.deepEqual(requests.at(-2), { op: "select", runId: "run-abc", candidateId: "baseline" });
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
