// Run with: pnpm exec tsx --test tests/desktop-engine-menu-bar.test.ts
// specs/orvlet-engine.md, "Local models page and menu bar": the menu bar extra as the engine's small
// control surface. The memory line (GPU memory, model, KV cache, pressure), the Load Model submenu
// (chat models only, the loaded one checked and first, at most 12, a click loads), the Recent Log
// submenu (the last 6 entries as stats lines, cut to 90 characters), Engine Monitor… and Local
// Models Settings…, and what a stopped or missing engine shows.
import assert from "node:assert/strict";
import test from "node:test";
import type { MenuItemConstructorOptions } from "electron";
import { getDesktopMenuMessage, type DesktopMenuMessageId } from "../packages/shared/src/index.ts";
import type { OrvletEngineModel, OrvletEngineSupervisorState } from "../packages/shared/src/orvlet-engine.ts";
import type { OrvletEngineLogEntry } from "../packages/shared/src/orvlet-engine-monitor.ts";
import {
  buildMenuBarTemplate,
  mergeWindowTaskMenuSummaries,
  QUICK_ENTRY_MENU_LABEL,
} from "../packages/desktop/src/main/desktopNativeMenuTemplates.ts";
import {
  MENU_MODEL_LIMIT,
  orvletEngineLoadMenuModels,
  orvletEngineLogMenuLines,
  orvletEngineMemoryMenuLine,
  orvletEngineMenuStatus,
  type EngineMenuSection,
} from "../packages/desktop/src/main/desktopEngineMenu.ts";

type Item = MenuItemConstructorOptions;
const label = (id: DesktopMenuMessageId) => getDesktopMenuMessage("en-US", id);
const GB = 1024 ** 3;

function runningState(overrides: { pressure?: number; kvCacheBytes?: number; model?: boolean } = {}): OrvletEngineSupervisorState {
  return {
    process: "running",
    generation: 2,
    port: 5555,
    status: {
      state: "ready",
      model:
        overrides.model === false
          ? null
          : { id: "mlx/qwen", name: "Qwen3-8B-4bit", format: "mlx", contextTokens: 32_768, weightsBytes: Math.round(4.3 * GB), loadedAt: 0, loadSeconds: 2, supportsTools: true },
      memory: {
        budgetBytes: 100 * GB,
        availableBytes: 80 * GB,
        reservedBytes: 6 * GB,
        mlxActiveBytes: 0,
        mlxCacheBytes: 0,
        mlxPeakBytes: 0,
        physicalBytes: 128 * GB,
        ...(overrides.kvCacheBytes !== undefined ? { kvCacheBytes: overrides.kvCacheBytes } : {}),
      },
      conditions: { memoryPressure: overrides.pressure ?? 0, thermalState: 0, lowPowerMode: false },
      requestsServed: 0,
      requestsWaiting: 0,
      promptReuse: true,
      retainedPromptTokens: 0,
      lastReusedPromptTokens: 0,
      idleUnloadSeconds: 900,
    },
  };
}

function model(id: string, kind: OrvletEngineModel["kind"] = "chat", sizeBytes = 2 * GB): OrvletEngineModel {
  return { id, name: id.split("/").pop() ?? id, source: "orvlet", format: "mlx", path: `/m/${id}`, sizeBytes, kind, readiness: "ready" };
}

function logEntry(second: number, event = "request"): OrvletEngineLogEntry {
  return {
    time: `2026-09-29T12:00:${String(second).padStart(2, "0")}.000Z`,
    level: "info",
    event,
    fields:
      event === "request"
        ? { route: "/v1/chat/completions", model: "mlx/qwen-with-a-rather-long-model-identifier-for-the-menu", status: 200, outcome: "completed", promptTokens: 1200, outputTokens: 300, ttftMs: 180, tokensPerSecond: 41.5, durationMs: 7400 }
        : { model: "mlx/qwen" },
  };
}

function engineItems(section: EngineMenuSection): Item[] {
  const menu = buildMenuBarTemplate({
    label,
    summary: mergeWindowTaskMenuSummaries([]),
    newTask: () => undefined,
    openApp: () => undefined,
    quit: () => undefined,
    openTask: () => undefined,
    engine: section,
  });
  // The engine group sits between "No active tasks" and New Task.
  const start = menu.findIndex((item) => String(item.label).startsWith("Orvlet Engine:"));
  const end = menu.findIndex((item) => item.label === "New Task");
  return menu.slice(start, end).filter((item) => item.type !== "separator");
}

test("the memory line names GPU memory against its working set, the model, the KV cache and high pressure", () => {
  const system = { physicalBytes: 128 * GB, metalAllocatedBytes: Math.round(5.6 * GB), metalRecommendedWorkingSetBytes: 96 * GB };
  assert.equal(
    orvletEngineMemoryMenuLine(runningState({ kvCacheBytes: 512 * 1024 ** 2 }), system),
    "GPU memory 5.6 GB of 96.0 GB · model 4.3 GB · KV cache 512 MB",
  );
  assert.equal(
    orvletEngineMemoryMenuLine(runningState({ pressure: 2, model: false }), { physicalBytes: 1, metalAllocatedBytes: 300 * 1024 ** 2 }),
    "GPU memory 300 MB · memory pressure critical",
  );
  assert.equal(
    orvletEngineMemoryMenuLine(runningState({ model: false }), { physicalBytes: 1, metalAllocatedBytes: 0 }),
    "GPU memory 0 MB",
  );
  assert.match(orvletEngineMemoryMenuLine(runningState({ pressure: 1 }), undefined) ?? "", /model 4\.3 GB · memory pressure high$/u);
  assert.equal(orvletEngineMemoryMenuLine({ process: "stopped", generation: 1 }, system), undefined);
});

test("Load Model lists chat models only, the loaded one first and checked, at most 12", () => {
  const models = [
    model("a/one"),
    model("b/embed", "embedding"),
    model("mlx/qwen", "chat", Math.round(4.3 * GB)),
    model("c/unsupported", "unsupported"),
    ...Array.from({ length: 14 }, (_, index) => model(`d/extra-${index}`)),
  ];
  const items = orvletEngineLoadMenuModels(models, "mlx/qwen");
  assert.equal(items.length, MENU_MODEL_LIMIT);
  assert.deepEqual(items[0], { id: "mlx/qwen", label: "qwen (4.3 GB)", loaded: true });
  assert.deepEqual(items[1], { id: "a/one", label: "one (2.0 GB)", loaded: false });
  assert.ok(items.every((item) => !item.id.startsWith("b/") && !item.id.startsWith("c/")));
  assert.deepEqual(orvletEngineLoadMenuModels([model("mlx/zero", "chat", 0)], undefined)[0], {
    id: "mlx/zero",
    label: "zero (0 MB)",
    loaded: false,
  });
});

test("Recent Log shows the last six entries as stats lines cut to 90 characters", () => {
  const lines = orvletEngineLogMenuLines([...Array.from({ length: 8 }, (_, index) => logEntry(index)), logEntry(9, "model.loaded")]);
  assert.equal(lines.length, 6);
  assert.ok(lines.every((line) => line.length <= 90), lines.join("\n"));
  assert.match(lines[0]!, /info request /u);
  assert.ok(lines[0]!.endsWith("…"));
  assert.match(lines.at(-1)!, /info model\.loaded model=mlx\/qwen$/u);
});

test("a running engine's section: status, memory, Load Model, Recent Log, Engine Monitor and Local Models Settings", () => {
  const calls: string[] = [];
  const state = runningState();
  const items = engineItems({
    status: orvletEngineMenuStatus(state),
    available: true,
    running: true,
    modelLoaded: true,
    start: () => calls.push("start"),
    stop: () => calls.push("stop"),
    unload: () => calls.push("unload"),
    memoryLine: "GPU memory 5.6 GB of 96.0 GB · model 4.3 GB",
    models: orvletEngineLoadMenuModels([model("mlx/qwen"), model("a/one")], "mlx/qwen"),
    load: (id) => calls.push(`load:${id}`),
    logLines: ["12:00:01 info engine.started"],
    openMonitor: () => calls.push("monitor"),
    openSettings: () => calls.push("settings"),
  });
  assert.deepEqual(
    items.map((item) => String(item.label)),
    [
      "Orvlet Engine: Qwen3-8B-4bit (4.3 GB)",
      "Unload Model",
      "Stop Orvlet Engine",
      "GPU memory 5.6 GB of 96.0 GB · model 4.3 GB",
      "Load Model",
      "Recent Log",
      "Engine Monitor…",
      "Local Models Settings…",
    ],
  );
  assert.equal(items[3]!.enabled, false, "the memory line is information only");
  const loadMenu = items[4]!.submenu as Item[];
  assert.deepEqual(
    loadMenu.map((item) => [item.label, item.type, item.checked]),
    [
      ["qwen (2.0 GB)", "checkbox", true],
      ["one (2.0 GB)", "checkbox", false],
    ],
  );
  assert.equal(loadMenu[0]!.click, undefined, "choosing the loaded model does nothing");
  (loadMenu[1]!.click as () => void)();
  const logMenu = items[5]!.submenu as Item[];
  assert.deepEqual(logMenu.map((item) => [item.label, item.enabled]), [["12:00:01 info engine.started", false]]);
  for (const item of items.slice(6)) (item.click as () => void)();
  assert.deepEqual(calls, ["load:a/one", "monitor", "settings"]);
});

test("a stopped engine shows Start, Engine Monitor and Local Models Settings but no live submenus", () => {
  const items = engineItems({
    status: orvletEngineMenuStatus({ process: "stopped", generation: 1 }),
    available: true,
    running: false,
    modelLoaded: false,
    start: () => undefined,
    stop: () => undefined,
    unload: () => undefined,
    memoryLine: "stale",
    models: [{ id: "x", label: "x", loaded: false }],
    load: () => undefined,
    logLines: ["stale"],
    openMonitor: () => undefined,
    openSettings: () => undefined,
  });
  assert.deepEqual(
    items.map((item) => String(item.label)),
    ["Orvlet Engine: stopped", "Start Orvlet Engine", "Engine Monitor…", "Local Models Settings…"],
  );
  const missing = engineItems({
    status: orvletEngineMenuStatus({ process: "unavailable", generation: 0 }),
    available: false,
    running: false,
    modelLoaded: false,
    start: () => undefined,
    stop: () => undefined,
    unload: () => undefined,
    openMonitor: () => undefined,
    openSettings: () => undefined,
  });
  assert.deepEqual(items.length > 0 && missing.map((item) => String(item.label)), ["Orvlet Engine: not included"]);
});

test("Quick Entry… follows New Task only while Quick Entry is on (specs/native-desktop-edges.md)", () => {
  const calls: string[] = [];
  const base = {
    label,
    summary: mergeWindowTaskMenuSummaries([]),
    newTask: () => calls.push("new"),
    openApp: () => calls.push("open"),
    quit: () => calls.push("quit"),
    openTask: () => undefined,
  };
  const on = buildMenuBarTemplate({ ...base, quickEntry: () => calls.push("quick-entry") });
  const labelsOn = on.map((item) => (item.type === "separator" ? "---" : String(item.label)));
  const at = labelsOn.indexOf("New Task");
  assert.deepEqual(labelsOn.slice(at, at + 3), ["New Task", QUICK_ENTRY_MENU_LABEL, "Open Orvlet"]);
  (on.find((item) => item.label === QUICK_ENTRY_MENU_LABEL)!.click as () => void)();
  assert.deepEqual(calls, ["quick-entry"]);
  const off = buildMenuBarTemplate(base);
  assert.equal(off.some((item) => item.label === QUICK_ENTRY_MENU_LABEL), false);
});
