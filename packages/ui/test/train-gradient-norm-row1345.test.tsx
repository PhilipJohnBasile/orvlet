import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { TrainingJob } from "@orvlet/shared";
import { TrainJobsCard } from "../src/settings/model-library/TrainJobsCard.js";

const job = (values: readonly { iteration: number; value: number }[]): TrainingJob => ({
  id: "gradient-norm-chart-test",
  kind: "train",
  name: "local fine-tune",
  state: "running",
  createdAt: 1,
  updatedAt: 2,
  attempt: 1,
  iteration: values.at(-1)?.iteration ?? 1,
  iterations: 10,
  trainLoss: [{ iteration: 1, loss: 1.4 }, { iteration: values.at(-1)?.iteration ?? 2, loss: 0.8 }],
  gradientNorm: [...values],
});

test("running Train job renders a labelled live gradient-norm chart", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(<TrainJobsCard jobs={[job([{ iteration: 1, value: 0.8 }, { iteration: 2, value: 1.4 }])]} call={async () => ({ ok: true })} onReveal={() => {}} />),
    );
    const chart = container.querySelector<SVGSVGElement>('[data-testid="train-gradient-norm-chart"]');
    assert.ok(chart);
    assert.equal(chart.getAttribute("role"), "img");
    assert.match(chart.getAttribute("aria-label") ?? "", /Gradient norm from 0\.80 to 1\.40/u);
    assert.equal(chart.querySelector("polyline")?.getAttribute("points"), "0.0,48.0 26.7,0.0");
  } finally {
    await act(async () => root.unmount());
  }
});

test("a single gradient-norm sample does not look like a plotted series", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(<TrainJobsCard jobs={[job([{ iteration: 1, value: 0.8 }])]} call={async () => ({ ok: true })} onReveal={() => {}} />),
    );
    assert.equal(container.querySelector('[data-testid="train-gradient-norm-chart"]'), null);
  } finally {
    await act(async () => root.unmount());
  }
});

test("a resumed job says whether the optimizer was restored or restarted (row 1556)", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const resumed = (resume: NonNullable<TrainingJob["resume"]>): TrainingJob => ({ ...job([{ iteration: 6, value: 0.8 }]), resume });
  try {
    await act(async () =>
      root.render(
        <TrainJobsCard
          jobs={[resumed({ mode: "exact", iteration: 5, reasons: [], detail: "restored" })]}
          call={async () => ({ ok: true })}
          onReveal={() => {}}
        />,
      ),
    );
    const exact = container.querySelector('[data-testid="train-job-resume-mode"]');
    assert.equal(exact?.getAttribute("data-resume-mode"), "exact");
    assert.match(exact?.textContent ?? "", /Exact resume from iteration 5/u);
    await act(async () =>
      root.render(
        <TrainJobsCard
          jobs={[resumed({ mode: "optimizerRestart", iteration: 5, reasons: ["noTrainingState"], detail: "adapter-only" })]}
          call={async () => ({ ok: true })}
          onReveal={() => {}}
        />,
      ),
    );
    const restart = container.querySelector('[data-testid="train-job-resume-mode"]');
    assert.equal(restart?.getAttribute("data-resume-mode"), "optimizerRestart");
    assert.match(restart?.textContent ?? "", /fresh optimizer \(not an exact resume\)/u);
    assert.doesNotMatch(restart?.textContent ?? "", /Exact resume from/u);
  } finally {
    await act(async () => root.unmount());
  }
});
