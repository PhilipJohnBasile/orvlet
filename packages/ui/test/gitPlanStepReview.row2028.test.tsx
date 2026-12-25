// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 2028 (specs/plan-step-review.md): the "Review each finished plan step" setting with its fix
// rounds, and the Review pane's plan-step reviews (records from the Local Host filed in the change
// review store the manual reviewer uses). Run with:
// pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/gitPlanStepReview.row2028.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { AutoCommitSettings, AutoCommitState } from "@orvlet/shared";
import type { PlanStepReviewRecord } from "@orvlet/shared/plan-step-review";
import type { IServiceAccessor } from "@orvlet/services";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { TabStoreProvider } from "../src/store/TabStoreProvider.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { GitAutoCommitSection } from "../src/settings/GitAutoCommitSection.js";
import { PlanStepReviewCard } from "../src/GitPane/PlanStepReviewCard.js";
import { usePlanStepReviews } from "../src/GitPane/usePlanStepReviews.js";
import { useChangeReviewStore } from "../src/lib/changeReviewStore.js";
import { buildPlanStepReviewEntry, getPlanStepReviewKey } from "../src/lib/planStepReviewEntry.js";

const pause = () => new Promise((resolve) => setTimeout(resolve, 0));

test("the plan-step review switch is off by default, saves itself and the fix rounds, and keeps the other settings", async () => {
  let state: AutoCommitState = { settings: { enabled: false, commitPlanSteps: true, verifyCommand: "pnpm test" }, recent: [] };
  const saved: AutoCommitSettings[] = [];
  const gitService = {
    getAutoCommit: async () => state,
    setAutoCommit: async (request: { settings: AutoCommitSettings }) => {
      saved.push(request.settings);
      state = { ...state, settings: request.settings };
      return state;
    },
  };
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <ServiceProvider services={{ gitService } as unknown as IServiceAccessor}>
        <OrvletIntlProvider>
          <GitAutoCommitSection workspacePath="/work/project" />
        </OrvletIntlProvider>
      </ServiceProvider>,
    );
    await pause();
    await pause();
  });
  try {
    const toggle = () => container.querySelector<HTMLButtonElement>('[data-testid="git-plan-step-review"]')!;
    const roundsGroup = () => container.querySelector<HTMLElement>('[data-testid="git-plan-step-review-rounds"]')!;
    const roundOption = (n: number) => container.querySelector<HTMLButtonElement>(`[data-testid="git-plan-step-review-rounds-${n}"]`)!;
    assert.ok(toggle(), "the switch is shown");
    assert.equal(toggle().getAttribute("aria-checked"), "false", "off by default");
    assert.match(container.textContent ?? "", /Review each finished plan step/u);
    assert.match(container.textContent ?? "", /spends model calls/u);
    assert.equal(roundOption(2).getAttribute("aria-checked"), "true", "fix rounds default to 2");
    assert.deepEqual(
      [...roundsGroup().querySelectorAll('[role="radio"]')].map((option) => option.textContent),
      ["0", "1", "2", "3"],
    );

    await act(async () => {
      toggle().click();
      await pause();
      await pause();
    });
    assert.deepEqual(saved.at(-1), { enabled: false, commitPlanSteps: true, reviewPlanSteps: true, verifyCommand: "pnpm test" });
    assert.equal(toggle().getAttribute("aria-checked"), "true");

    await act(async () => {
      roundOption(3).click();
      await pause();
      await pause();
    });
    assert.deepEqual(saved.at(-1), { enabled: false, commitPlanSteps: true, reviewPlanSteps: true, planReviewFixRounds: 3, verifyCommand: "pnpm test" });
    assert.equal(roundOption(3).getAttribute("aria-checked"), "true");

    // The per-turn switch keeps both review settings.
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="git-auto-commit-enabled"]')!.click();
      await pause();
      await pause();
    });
    assert.equal(saved.at(-1)?.reviewPlanSteps, true);
    assert.equal(saved.at(-1)?.planReviewFixRounds, 3);

    await act(async () => {
      toggle().click();
      await pause();
      await pause();
    });
    assert.equal(saved.at(-1)?.reviewPlanSteps, undefined, "turning it off drops only the review flag");
    assert.equal(saved.at(-1)?.planReviewFixRounds, 3, "the chosen fix rounds are kept");
  } finally {
    await act(async () => root.unmount());
  }
});

const record = (extra: Partial<PlanStepReviewRecord> & Pick<PlanStepReviewRecord, "id" | "status">): PlanStepReviewRecord => ({
  at: 1,
  taskId: "task-1",
  workspacePath: "/w",
  step: "Add the parser",
  round: 0,
  fixRounds: 2,
  message: "",
  ...extra,
});

const PATCH = ["diff --git a/src/p.ts b/src/p.ts", "--- a/src/p.ts", "+++ b/src/p.ts", "@@ -1,2 +1,3 @@", " const a = 1;", "+const b = read();", " export { a };", ""].join("\n");

test("the entry builder files findings from the newest round of each step, anchored and tagged with the step", () => {
  const key = getPlanStepReviewKey({ workspacePath: "/w" });
  const entry = buildPlanStepReviewEntry({
    key,
    now: 5,
    records: [
      record({
        id: "job1:0",
        status: "changes-requested",
        verdict: { verdict: "request_changes", summary: "Bug.", findings: [{ path: "src/p.ts", line: 2, severity: "major", body: "Old finding." }] },
        files: [{ path: "src/p.ts", patch: PATCH }],
      }),
      record({
        id: "job1:1",
        round: 1,
        at: 2,
        status: "changes-requested",
        verdict: { verdict: "request_changes", summary: "Still.", findings: [{ path: "src/p.ts", line: 2, severity: "blocker", body: "Wrong call.\nMore." }, { path: "missing.ts", severity: "nit", body: "Not in the patch." }] },
        files: [{ path: "src/p.ts", patch: PATCH }],
      }),
    ],
  });
  assert.equal(entry.key, key);
  assert.equal(entry.status, "done");
  assert.equal(entry.findings.length, 1, "the earlier round is superseded; the finding outside the reviewed files is dropped");
  assert.equal(entry.droppedCount, 1);
  const [finding] = entry.findings;
  assert.equal(finding?.title, "[Add the parser] Wrong call.");
  assert.equal(finding?.priority, "P0");
  assert.equal(finding?.anchored, true, "line 2 is an added line of the patch");
  assert.equal(finding?.id, "job1:1#0");
  const running = buildPlanStepReviewEntry({ key, now: 5, records: [record({ id: "job2:0", status: "reviewing" })] });
  assert.equal(running.status, "running");
});

test("the Review pane hook files the Host's records in the change review store and the card shows them", async () => {
  useChangeReviewStore.setState({ entries: {} });
  const listed: PlanStepReviewRecord[] = [
    record({
      id: "job1:0",
      status: "changes-requested",
      message: "Changes requested; fix request 1 of 2 sent to the task.",
      verdict: { verdict: "request_changes", summary: "Bug.", findings: [{ path: "src/p.ts", line: 2, severity: "major", body: "Wrong call." }] },
      files: [{ path: "src/p.ts", patch: PATCH }],
    }),
  ];
  let listener: ((entry: PlanStepReviewRecord) => void) | null = null;
  const planStepReviewService = {
    list: async () => listed,
    onDidChange: (fn: (entry: PlanStepReviewRecord) => void) => {
      listener = fn;
      return { dispose() { listener = null; } };
    },
  };
  function Harness() {
    const reviews = usePlanStepReviews({ workspacePath: "/w" });
    return <PlanStepReviewCard storeKey={reviews.key} records={reviews.latest} />;
  }
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <ServiceProvider services={{ planStepReviewService } as unknown as IServiceAccessor}>
        <TabStoreProvider>
          <Harness />
        </TabStoreProvider>
      </ServiceProvider>,
    );
    await pause();
    await pause();
  });
  try {
    const key = getPlanStepReviewKey({ workspacePath: "/w" });
    assert.equal(useChangeReviewStore.getState().entries[key]?.findings.length, 1, "the finding is in the same store the manual reviewer uses");
    assert.match(container.textContent ?? "", /Add the parser/u);
    assert.match(container.textContent ?? "", /Changes requested/u);
    assert.match(container.textContent ?? "", /Wrong call\./u);

    // A later round arrives: the fix was reviewed and approved; the old finding is superseded.
    await act(async () => {
      listener?.(record({ id: "job1:1", round: 1, at: 2, status: "approved", message: "Approved.", verdict: { verdict: "approve", summary: "Fixed.", findings: [] }, files: [{ path: "src/p.ts", patch: PATCH }] }));
      await pause();
    });
    assert.equal(useChangeReviewStore.getState().entries[key]?.findings.length, 0);
    assert.match(container.textContent ?? "", /Approved/u);
    assert.doesNotMatch(container.textContent ?? "", /Wrong call\./u);

    // A failed review is shown as failed, never as approved.
    await act(async () => {
      listener?.(record({ id: "job3:0", at: 3, step: "Wire it up", status: "failed", message: "Review failed: The answer is not valid JSON." }));
      await pause();
    });
    const rows = [...container.querySelectorAll('[data-testid="plan-step-review-row"]')].map((row) => row.getAttribute("data-status"));
    assert.deepEqual(rows, ["approved", "failed"]);
    assert.match(container.textContent ?? "", /Review failed/u);
  } finally {
    await act(async () => root.unmount());
  }
});
