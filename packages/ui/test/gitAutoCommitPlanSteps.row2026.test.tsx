// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Settings -> Git -> Automatic commits -> "Commit after each finished plan step"
// (specs/auto-commit.md, "Plan steps"): off by default, saved through the Git service, independent of
// the per-turn switch, and the outcome history names the step. Run with:
// pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/gitAutoCommitPlanSteps.row2026.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { AutoCommitSettings, AutoCommitState } from "@orvlet/shared";
import type { IServiceAccessor } from "@orvlet/services";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { GitAutoCommitSection } from "../src/settings/GitAutoCommitSection.js";

const pause = () => new Promise((resolve) => setTimeout(resolve, 0));

test("the plan-step switch is off by default, saves only itself, and the history names the step", async () => {
  let state: AutoCommitState = {
    settings: { enabled: false },
    recent: [{ at: 1, taskId: "t", status: "skipped", message: "The step changed nothing; nothing was committed.", step: "Rename the helper", files: [] }],
  };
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
    const toggle = () => container.querySelector<HTMLButtonElement>('[data-testid="git-auto-commit-plan-steps"]')!;
    assert.ok(toggle(), "the switch is shown");
    assert.equal(toggle().getAttribute("aria-checked"), "false", "off by default");
    assert.match(container.textContent ?? "", /Commit after each finished plan step/u);
    assert.match(container.textContent ?? "", /step .Rename the helper./u, "the history names the step");

    await act(async () => {
      toggle().click();
      await pause();
      await pause();
    });
    assert.deepEqual(saved.at(-1), { enabled: false, commitPlanSteps: true }, "the per-turn switch is untouched");
    assert.equal(toggle().getAttribute("aria-checked"), "true");

    // The per-turn switch keeps the plan-step setting.
    const perTurn = container.querySelector<HTMLButtonElement>('[data-testid="git-auto-commit-enabled"]')!;
    await act(async () => {
      perTurn.click();
      await pause();
      await pause();
    });
    assert.deepEqual(saved.at(-1), { enabled: true, commitPlanSteps: true });

    await act(async () => {
      toggle().click();
      await pause();
      await pause();
    });
    assert.deepEqual(saved.at(-1), { enabled: true }, "turning it off drops only the plan-step flag");
  } finally {
    await act(async () => root.unmount());
  }
});
