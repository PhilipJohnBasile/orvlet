// Unit tests of the packaged-app metrics helpers (ledger row 1618).
import assert from "node:assert/strict";
import test from "node:test";
import {
  classifyElectronProcess,
  descendantsOf,
  memoryByRole,
  parsePsTable,
  quantile,
  startupTimeline,
  summarize,
  summarizeCpuProfile,
  summarizeRecords,
} from "./fixtures/desktop-startup-metrics-lib.row1618.mjs";

test("startupTimeline measures every mark from process creation and skips missing ones", () => {
  const timeline = startupTimeline(
    { createdAt: 1000, mainStart: 1100, appReady: 1300, loadUrl: 1400 },
    { rendererStart: 1600, liveShellRevealed: 2500, databaseReady: Number.NaN },
    { composerVisible: 2600, ignored: undefined },
  );
  assert.deepEqual(timeline, {
    mainStart: 100,
    appReady: 300,
    loadUrl: 400,
    rendererStart: 600,
    liveShellRevealed: 1500,
    composerVisible: 1600,
  });
  assert.equal(startupTimeline(null, {}), null);
  assert.equal(startupTimeline({ createdAt: Number.NaN }, {}), null);
});

test("quantile and summarize use linear interpolation over finite values only", () => {
  assert.equal(quantile([], 0.5), null);
  assert.equal(quantile([3, 1, 2], 0.5), 2);
  assert.equal(quantile([1, 2, 3, 4], 0.5), 2.5);
  assert.equal(quantile([0, 10], 0.9), 9);
  assert.deepEqual(summarize([5, Number.NaN, 1, 3]), { n: 3, min: 1, median: 3, p90: 4.6, max: 5, mean: 3 });
  assert.deepEqual(summarize([]), { n: 0 });
  assert.deepEqual(summarizeRecords([{ a: 1, b: "x" }, { a: 3 }, null]), {
    a: { n: 2, min: 1, median: 2, p90: 2.8, max: 3, mean: 2 },
  });
});

test("classifyElectronProcess names the Local Host and scheduler utility processes", () => {
  assert.equal(classifyElectronProcess({ type: "Browser" }), "main");
  assert.equal(classifyElectronProcess({ type: "Tab" }), "renderer");
  assert.equal(classifyElectronProcess({ type: "GPU" }), "gpu");
  assert.equal(classifyElectronProcess({ type: "Utility", name: "orvlet-host-main" }), "local-host");
  assert.equal(classifyElectronProcess({ type: "Utility", serviceName: "orvlet-cron-scheduler" }), "scheduler");
  assert.equal(classifyElectronProcess({ type: "Utility", name: "Network Service", serviceName: "network.mojom.NetworkService" }), "network");
  assert.equal(classifyElectronProcess({ type: "Utility", name: "Storage Service" }), "storage");
  assert.equal(classifyElectronProcess({ type: "Utility", name: "Audio Service" }), "other-utility");
  assert.equal(classifyElectronProcess({ type: "Zygote" }), "zygote");
});

test("process tree: parsePsTable, descendantsOf and memoryByRole count each pid once", () => {
  const rows = parsePsTable(
    [
      "  10     1  204800 /Applications/Orvlet.app/Contents/MacOS/Orvlet",
      "  11    10  102400 /Applications/Orvlet.app/Contents/Frameworks/Orvlet Helper (Renderer).app/Contents/MacOS/Orvlet Helper (Renderer)",
      "  12    10   51200 /Applications/Orvlet.app/Contents/Frameworks/Orvlet Helper.app/Contents/MacOS/Orvlet Helper",
      "  13    12   20480 /Applications/Orvlet.app/Contents/Resources/orvlet/node",
      "  99     1   99999 /usr/bin/unrelated",
      "garbage line",
    ].join("\n"),
  );
  assert.equal(rows.length, 5);
  assert.deepEqual(descendantsOf(rows, 10).map((row) => row.pid), [10, 11, 12, 13]);
  const memory = memoryByRole(
    [
      { pid: 10, type: "Browser", memory: { workingSetSize: 204800 } },
      { pid: 11, type: "Tab", memory: { workingSetSize: 102400 } },
      { pid: 12, type: "Utility", name: "orvlet-host-main", memory: { workingSetSize: 51200 } },
    ],
    rows,
    10,
  );
  assert.deepEqual(memory, { main: 200, renderer: 100, "local-host": 50, "child:node": 20, total: 370 });
});

test("summarizeCpuProfile attributes self and inclusive time and groups by script", () => {
  const profile = {
    startTime: 0,
    endTime: 4000,
    nodes: [
      { id: 1, callFrame: { functionName: "(root)", url: "", lineNumber: -1, columnNumber: -1 }, children: [2] },
      { id: 2, callFrame: { functionName: "boot", url: "file:///x/app.asar/out/main/index.js", lineNumber: 0, columnNumber: 9 }, children: [3] },
      { id: 3, callFrame: { functionName: "parse", url: "file:///x/app.asar/out/main/chunk.js", lineNumber: 4, columnNumber: 0 }, children: [] },
    ],
    samples: [2, 3, 3, 3],
    timeDeltas: [0, 1000, 1000, 1000],
  };
  const summary = summarizeCpuProfile(profile, { top: 5 });
  assert.equal(summary.durationMs, 4);
  assert.equal(summary.sampledMs, 4);
  assert.deepEqual(summary.topSelf, [
    { name: "parse out/main/chunk.js:5:1", ms: 3 },
    { name: "boot out/main/index.js:1:10", ms: 1 },
  ]);
  assert.equal(summary.topInclusive[0].name, "boot out/main/index.js:1:10");
  assert.equal(summary.topInclusive[0].ms, 4);
  assert.deepEqual(summary.topScriptsSelf.map((row) => row.ms), [3, 1]);
});
