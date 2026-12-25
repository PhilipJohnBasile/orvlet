// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/engineResourceTimelineV153Row1289.test.tsx
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { JSDOM } from "jsdom";
import {
  appendEngineResourceSample,
  engineResourcePointTitle,
  engineResourceTimelinePath,
  EngineResourceTimelineV153Row1289,
  type EngineResourceTimelinePoint,
} from "../src/settings/model-library/EngineResourceTimelineV153Row1289.js";

const sample = (sampledAt: number, cpuPercent: number | null, gpuPercent: number | null, cpuWindowSeconds?: number) => ({
  sampledAt,
  cpuPercent,
  gpuPercent,
  gpuSource: "ioregistry-best-effort" as const,
  ...(cpuWindowSeconds === undefined ? {} : { cpuWindowSeconds }),
});

test("every plotted point names its value, local time, counter and confidence", () => {
  const point: EngineResourceTimelinePoint = { sampledAt: 1_800_000_000, cpuPercent: 9.64, gpuPercent: 57, cpuWindowSeconds: 1.02 };
  const time = new Date(1_800_000_000 * 1000).toLocaleTimeString("en-US");
  assert.equal(engineResourcePointTitle(point, "cpuPercent"),
    `CPU 9.6% at ${time} (Mach host_processor_info tick deltas, over 1.0 s; documented counter)`);
  assert.equal(engineResourcePointTitle(point, "gpuPercent"),
    `GPU 57.0% at ${time} (IORegistry AGXAccelerator Device Utilization %; best effort, undocumented property)`);
  assert.match(engineResourcePointTitle({ ...point, gpuPercent: null }, "gpuPercent"), /^GPU not available at /u);
  const kept = appendEngineResourceSample([], sample(10, 20, 30, 1.5), true);
  assert.equal(kept[0]?.cpuWindowSeconds, 1.5, "the CPU window travels with its point");
});

test("only active-generation samples enter the rolling window and unavailable values stay gaps", () => {
  let points: EngineResourceTimelinePoint[] = [];
  points = appendEngineResourceSample(points, sample(100, 20, 35), false);
  assert.deepEqual(points, []);
  points = appendEngineResourceSample(points, sample(100, 20, 35), true);
  points = appendEngineResourceSample(points, sample(102, null, null), true);
  points = appendEngineResourceSample(points, sample(104, 60, null), true);
  assert.equal(points.length, 3);
  assert.equal(engineResourceTimelinePath(points, "cpuPercent").split("M").length - 1, 2);
  assert.equal(engineResourceTimelinePath(points, "gpuPercent").split("M").length - 1, 1);
  assert.deepEqual(appendEngineResourceSample(points, sample(103, 10, 10), true), points, "stale arrivals are ignored");

  points = appendEngineResourceSample(points, sample(165, 50, 75), true);
  assert.deepEqual(points.map((point) => point.sampledAt), [165], "samples older than 60 seconds are dropped");
  assert.equal(engineResourceTimelinePath(points, "cpuPercent").startsWith("M"), true);
});

test("the mounted Engine card collects while generating, names its counters and always marks ANE unavailable", async () => {
  const dom = new JSDOM("<!doctype html><div id='root'></div>", { url: "http://localhost" });
  const names = ["window", "document", "navigator", "HTMLElement", "IS_REACT_ACT_ENVIRONMENT"];
  const prior = new Map(names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  for (const name of names) {
    Object.defineProperty(globalThis, name, {
      configurable: true,
      writable: true,
      value: name === "IS_REACT_ACT_ENVIRONMENT" ? true : (dom.window as unknown as Record<string, unknown>)[name],
    });
  }
  const { createRoot } = await import("react-dom/client");
  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () => root.render(createElement(EngineResourceTimelineV153Row1289, { sample: sample(100, 25, 30), generating: false })));
    assert.match(container.textContent ?? "", /Apple Neural Engine \(ANE\): Unavailable\. macOS has no public utilization counter/u);
    assert.match(container.querySelector("[data-testid='engine-resource-utilization-empty']")?.textContent ?? "", /Start a generation/u);
    await act(async () => root.render(createElement(EngineResourceTimelineV153Row1289, { sample: sample(100, 25, 30), generating: true })));
    await act(async () => root.render(createElement(EngineResourceTimelineV153Row1289, { sample: sample(102, 45, 36, 2), generating: true })));
    const chart = container.querySelector("[data-testid='engine-resource-utilization-chart']");
    assert.ok(chart?.getAttribute("aria-label")?.includes("CPU 45.0%"));
    assert.ok(chart?.getAttribute("aria-label")?.includes("GPU 36.0%, best effort"));
    assert.match(container.querySelector("[data-testid='engine-resource-utilization-period']")?.textContent ?? "", /Current generation/u);
    assert.ok(chart?.querySelector("path[d^='M']"), "the CPU series is drawn from real monitor samples");
    assert.match(container.textContent ?? "", /GPU \(best effort\)/u);
    assert.match(container.querySelector("[data-testid='engine-resource-cpu-source']")?.textContent ?? "", /host_processor_info tick deltas.*documented counter/u);
    assert.match(container.querySelector("[data-testid='engine-resource-gpu-source']")?.textContent ?? "", /Device Utilization %.*whole GPU, all processes/u);
    const latest = container.querySelector("[data-testid='engine-resource-utilization-latest']")?.textContent ?? "";
    assert.match(latest, /latest sample .* · CPU window 2\.0 s/u);
    const cpuPoints = [...container.querySelectorAll("[data-testid='engine-resource-point-cpu'] title")].map((node) => node.textContent ?? "");
    assert.equal(cpuPoints.length, 2, "each CPU sample is a titled point");
    assert.match(cpuPoints[1] ?? "", /^CPU 45\.0% at .*over 2\.0 s; documented counter\)$/u);
    await act(async () => root.render(createElement(EngineResourceTimelineV153Row1289, { sample: sample(104, null, null), generating: true })));
    const unavailable = container.querySelector("[data-testid='engine-resource-utilization-chart']")?.getAttribute("aria-label") ?? "";
    assert.match(unavailable, /CPU Not available\. GPU Not available, best effort/u);
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const name of names) {
      const descriptor = prior.get(name);
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
});
