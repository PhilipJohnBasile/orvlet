import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test, { after } from "node:test";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { IPlatformService } from "@orvlet/shared";
import {
  MANAGED_ENGINE_RECIPES,
  type ManagedEngineBuild,
  type ManagedEngineHealthCheck,
  type ManagedEnginesStatus,
} from "@orvlet/shared/managed-engine-installs";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { ManagedEnginesGroup } from "../src/settings/local-models/ManagedEnginesGroup.js";
import { useManagedEngines } from "../src/settings/local-models/useManagedEngines.js";

after(() => testDom.window.close());
testDom.window.HTMLElement.prototype.scrollIntoView = () => {};

const LLAMA = MANAGED_ENGINE_RECIPES[0]!;
const REV = LLAMA.revisions[0]!;

function sampleBuild(): ManagedEngineBuild {
  return {
    revision: REV.commit,
    tag: REV.tag,
    recipeVersion: LLAMA.recipeVersion,
    installPath: `/tmp/engines/llama.cpp/${REV.commit}`,
    executablePath: `/tmp/engines/llama.cpp/${REV.commit}/bin/llama-server`,
    executableSha256: "a".repeat(64),
    sourceUrl: LLAMA.sourceUrl,
    builtAt: "2026-11-20T00:00:00.000Z",
    buildDevices: ["MTL0: Apple M4 Max"],
  };
}

async function flush(fn?: () => void) {
  await act(async () => {
    fn?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function Harness() {
  const controller = useManagedEngines();
  return <ManagedEnginesGroup controller={controller} />;
}

test("ManagedEnginesGroup & ManagedEngineUpdates render zero native <select>, support health inspection, and display active routing", async () => {
  let healthState: ManagedEngineHealthCheck | undefined;
  let status: ManagedEnginesStatus = {
    activeEngine: "llama.cpp",
    updates: {
      revision: 1,
      checking: false,
      rows: [
        {
          id: "llama.cpp",
          name: "llama.cpp",
          channel: "stable",
          management: "managed",
          state: "checked",
          installed: { tag: REV.tag, commit: REV.commit },
          externalPaths: [],
          message: "Up to date.",
        },
      ],
    },
    engines: [
      {
        engine: "llama.cpp",
        name: "llama.cpp",
        description: LLAMA.description,
        sourceUrl: LLAMA.sourceUrl,
        revisions: LLAMA.revisions,
        current: sampleBuild(),
        needsModel: true,
        server: { state: "running", baseUrl: "http://127.0.0.1:8080", pid: 4321, revision: REV.commit },
      },
    ],
  };

  const listeners = new Set<(next: ManagedEnginesStatus) => void>();
  const calls: string[] = [];
  const managedEngines: NonNullable<IPlatformService["managedEngines"]> = {
    getStatus: async () => structuredClone(status),
    preview: async () => {
      throw new Error("unused");
    },
    install: async () => structuredClone(status),
    cancel: async () => structuredClone(status),
    rollback: async () => structuredClone(status),
    remove: async () => structuredClone(status),
    chooseModel: async () => structuredClone(status),
    start: async () => structuredClone(status),
    stop: async () => structuredClone(status),
    setReleaseChannel: async (req) => {
      calls.push(`channel:${req.engine}:${req.channel}`);
      status = {
        ...status,
        updates: {
          ...status.updates!,
          revision: status.updates!.revision + 1,
          rows: status.updates!.rows.map((r) => (r.id === req.engine ? { ...r, channel: req.channel } : r)),
        },
      };
      return structuredClone(status);
    },
    setActive: async (req) => {
      calls.push(`active:${req.engine}`);
      status = { ...status, activeEngine: req.engine };
      return structuredClone(status);
    },
    inspectHealth: async (req) => {
      calls.push(`health:${req.engine}`);
      healthState = {
        engine: req.engine,
        state: "healthy",
        checkedAt: "2026-11-20T01:00:00.000Z",
        installedVersion: REV.tag,
        installedRevision: REV.commit,
        runningVersion: "0.6.0",
        executableIntact: true,
        endpoint: "http://127.0.0.1:8080/health",
        latencyMs: 4,
        detail: "Healthy (0.6.0) · binary verified · 4 ms loopback probe.",
      };
      status = {
        ...status,
        engines: status.engines.map((e) => (e.engine === req.engine ? { ...e, health: healthState } : e)),
      };
      for (const listener of listeners) listener(structuredClone(status));
      return healthState;
    },
    onStatusChanged: (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
  };

  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.append(container);
  const root: Root = createRoot(container);
  await act(async () => {
    root.render(
      <PlatformProvider platform={{ managedEngines } as unknown as IPlatformService}>
        <Harness />
      </PlatformProvider>,
    );
  });
  await flush();

  try {
    // DESIGN.md: zero native <select> elements in product chrome.
    assert.equal(container.querySelectorAll("select").length, 0, "must never render native <select>");

    // Active engine selector & Active badge rendered.
    assert.ok(container.querySelector('[data-testid="managed-engine-active-select"]'));
    assert.ok(container.querySelector('[data-testid="managed-engine-active-badge-llama.cpp"]'));

    // Click Check health and verify honest health/version display.
    const healthBtn = container.querySelector<HTMLButtonElement>('[data-testid="managed-engine-health-llama.cpp"]');
    assert.ok(healthBtn);
    await flush(() => healthBtn.click());
    await flush();
    assert.ok(calls.includes("health:llama.cpp"));
    const healthStatus = container.querySelector('[data-testid="managed-engine-health-status-llama.cpp"]');
    assert.ok(healthStatus);
    assert.match(healthStatus.textContent ?? "", /Healthy \(0\.6\.0\)/u);
    assert.match(healthStatus.textContent ?? "", /v0\.6\.0/u);

    // Switch channel via SegmentedControl (not native <select>).
    const channelGroup = container.querySelector('[data-testid="managed-channel-llama.cpp"]');
    assert.ok(channelGroup);
    const previewButton = [...channelGroup.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
      (b.textContent ?? "").includes("Beta / Preview / RC"),
    );
    assert.ok(previewButton);
    await flush(() => previewButton.click());
    await flush();
    assert.ok(calls.includes("channel:llama.cpp:preview"));
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
