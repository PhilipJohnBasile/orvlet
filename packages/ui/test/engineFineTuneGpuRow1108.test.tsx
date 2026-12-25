// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/engineFineTuneGpuRow1108.test.tsx
// Renderer fixture for the Engine monitor's fine-tune GPU card (row 1108). It covers the readout and
// the polling contract with a fake platform; the real IOKit sample and a real fine-tune are covered by
// tests/train-and-export.test.ts and the row 1108 Electron run, not here.
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { JSDOM } from "jsdom";
import type { IPlatformService, TrainingJob, TrainingRequest, TrainingResult } from "@orvlet/shared";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import {
  EngineFineTuneGpuCard,
  fineTuneGpuReadout,
} from "../src/settings/model-library/EngineFineTuneGpuCard.js";

const GiB = 1024 ** 3;

const job = (overrides: Partial<TrainingJob>): TrainingJob =>
  ({
    id: "job-1",
    kind: "train",
    state: "running",
    name: "codeword adapter",
    createdAt: 1,
    iteration: 40,
    iterations: 200,
    activeMemoryBytes: 1.5 * GiB,
    peakMemoryBytes: 2 * GiB,
    ...overrides,
  }) as unknown as TrainingJob;

test("the readout names the running fine-tune's GPU figure, memory and progress", () => {
  const readout = fineTuneGpuReadout([job({ gpuUtilization: 63.4 })]);
  assert.equal(readout.value, "63%");
  assert.equal(readout.detail, "codeword adapter · memory 1.5 GB now · peak 2.0 GB · iteration 40 of 200");
  assert.equal(readout.job?.id, "job-1");
});

test("no figure is invented: before the first sample, for other job kinds and without jobs", () => {
  assert.equal(fineTuneGpuReadout([job({})]).value, "Waiting for a GPU reading");
  assert.equal(fineTuneGpuReadout([job({ kind: "fuse", gpuUtilization: 50 })]).value, "No fine-tune running");
  assert.equal(fineTuneGpuReadout([job({ state: "completed", gpuUtilization: 50 })]).value, "No fine-tune running");
  assert.equal(fineTuneGpuReadout([job({ state: "paused", gpuUtilization: 50 })]).value, "No fine-tune running");
  assert.equal(fineTuneGpuReadout([]).value, "No fine-tune running");
  assert.equal(fineTuneGpuReadout(undefined).value, "No fine-tune running");
  // A fuse job listed first does not hide the running fine-tune.
  assert.equal(fineTuneGpuReadout([job({ id: "f", kind: "fuse", state: "running" }), job({ gpuUtilization: 12 })]).value, "12%");
});

function installDom(dom: JSDOM) {
  const names = ["window", "document", "navigator", "HTMLElement", "IS_REACT_ACT_ENVIRONMENT"];
  const prior = new Map(names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  for (const name of names) {
    Object.defineProperty(globalThis, name, {
      configurable: true,
      writable: true,
      value: name === "IS_REACT_ACT_ENVIRONMENT" ? true : (dom.window as unknown as Record<string, unknown>)[name],
    });
  }
  return () => {
    for (const name of names) {
      const descriptor = prior.get(name);
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  };
}

async function render(platform: Partial<IPlatformService>, props: { active: boolean; visible: boolean }) {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "http://localhost", pretendToBeVisual: true });
  const restore = installDom(dom);
  const root = createRoot(dom.window.document.getElementById("root")!);
  const draw = async (next: { active: boolean; visible: boolean }) => {
    await act(async () => {
      root.render(
        <PlatformProvider platform={platform as IPlatformService}>
          <EngineFineTuneGpuCard {...next} />
        </PlatformProvider>,
      );
    });
  };
  await draw(props);
  const text = (id: string) => dom.window.document.querySelector(`[data-testid='${id}']`)?.textContent ?? undefined;
  const dispose = async () => {
    await act(async () => root.unmount());
    dom.window.close();
    restore();
  };
  return { dom, draw, text, dispose };
}

const settle = (ms: number) => act(async () => { await new Promise((done) => setTimeout(done, ms)); });

test("the Engine tab card reads Main's training state and follows the live GPU sample", async () => {
  const requests: TrainingRequest[] = [];
  const answers: TrainingJob[][] = [[job({})], [job({ gpuUtilization: 87 })], [job({ state: "completed" })]];
  const platform: Partial<IPlatformService> = {
    trainAndExport: async (request: TrainingRequest): Promise<TrainingResult> => {
      requests.push(request);
      const jobs = answers.length > 1 ? answers.shift()! : answers[0]!;
      return { ok: true, state: { jobs } } as unknown as TrainingResult;
    },
  };
  const view = await render(platform, { active: true, visible: true });
  try {
    await settle(20);
    assert.equal(view.text("engine-fine-tune-gpu-value"), "Waiting for a GPU reading");
    assert.match(view.text("engine-fine-tune-gpu-detail") ?? "", /codeword adapter · memory 1\.5 GB now/u);
    // While a fine-tune runs the card asks every 2 s.
    await settle(2_200);
    assert.equal(view.text("engine-fine-tune-gpu-value"), "87%");
    assert.equal(view.dom.window.document.querySelector("[data-testid='engine-fine-tune-gpu']")?.getAttribute("data-running"), "true");
    await settle(2_100);
    assert.equal(view.text("engine-fine-tune-gpu-value"), "No fine-tune running");
    assert.ok(requests.every((request) => request.op === "state"), "the card only reads state");
    // Hidden tab or window: no further reads.
    await view.draw({ active: false, visible: true });
    const count = requests.length;
    await settle(5_300);
    assert.equal(requests.length, count, "no reads while the tab is not shown");
  } finally {
    await view.dispose();
  }
});

test("the card is absent where Train is unavailable and never polls", async () => {
  const view = await render({}, { active: true, visible: true });
  try {
    await settle(20);
    assert.equal(view.dom.window.document.querySelector("[data-testid='engine-fine-tune-gpu']"), null);
  } finally {
    await view.dispose();
  }
});

test("a failed read is shown, not retried silently into a figure", async () => {
  const view = await render(
    { trainAndExport: async () => ({ ok: false, error: "Main refused", state: { jobs: [] } }) as unknown as TrainingResult },
    { active: true, visible: true },
  );
  try {
    await settle(20);
    assert.equal(view.text("engine-fine-tune-gpu-value"), "No fine-tune running");
    assert.equal(view.dom.window.document.querySelector("[role='alert']")?.textContent, "Main refused");
  } finally {
    await view.dispose();
  }
});
