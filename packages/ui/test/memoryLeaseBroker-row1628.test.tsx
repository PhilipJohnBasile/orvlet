// Row 1628 (specs/unified-memory-lease-broker.md): Settings → Local models → Memory leases,
// rendered against a scripted IPlatformService.memoryLeases. Enrollment is an explicit click,
// waiters show their reasons, unleased holders are report-only, and a Hold can be released.
//
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/memoryLeaseBroker-row1628.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test, { after } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { LocalRuntimeStatus } from "@orvlet/services";
import type { IPlatformService } from "@orvlet/shared";
import {
  DEFAULT_MEMORY_LEASE_SETTINGS,
  MEMORY_LEASE_MEASUREMENT_NOTE,
  type MemoryLeaseEnrollRequest,
  type MemoryLeaseStatus,
} from "@orvlet/shared/memory-lease-broker";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { MemoryLeaseBrokerGroup } from "../src/settings/local-models/MemoryLeaseBrokerGroup.js";
import { TestProviders } from "./providerTestHarness.js";

after(() => testDom.window.close());

const GIB = 1024 ** 3;
const HOLD_ID = "6f0b8f39-5d53-4f61-9f1e-3a3f4e7c2a10";

function baseStatus(): MemoryLeaseStatus {
  return {
    available: true,
    settings: DEFAULT_MEMORY_LEASE_SETTINGS,
    engines: [{ id: "orvlet-engine", label: "Orvlet Engine", runtime: "orvlet-engine", unloadMethod: "orvlet-engine-unload", hasStartCommand: false, startedByOrvlet: false, rank: 0, boundary: "engine-turn" }],
    leases: [
      { id: HOLD_ID, engineId: "hold", engineLabel: "Video export", model: "Video export", priority: "hold", sizeBytes: 10 * GIB, sizeSource: "requested", state: "active", busy: false, contested: false, grantedAt: 1, lastUsedAt: 1, expiresAt: 2 },
    ],
    waiters: [
      { id: "w1", engineId: "orvlet-engine", engineLabel: "Orvlet Engine", model: "qwen", priority: "foreground", sizeBytes: 5 * GIB, requestedAt: 1, reason: 'Memory is held by the Hold "Video export" until it is released or times out.' },
    ],
    unleased: [{ pid: 4242, name: "llama-server", footprintBytes: 2 * GIB, firstSeenAt: 1, engineId: "ext-aaaaaaaaaaaa", models: ["orvlet-test-llama1b:latest"] }],
    counts: { requests: 3, grants: 2, handoffs: 1, drains: 1, stuck: 0, refusals: 0, unprotected: 0, signals: 0 },
    memory: { sampledAt: 1, availableBytes: 40 * GIB, totalBytes: 128 * GIB },
    recentEvents: [{ seq: 7, at: 1, type: "release", engineLabel: "Ollama", model: "qwen", footprintBeforeBytes: 20 * GIB, footprintAfterBytes: 1 * GIB, measurement: "phys_footprint" }],
    measurementNote: MEMORY_LEASE_MEASUREMENT_NOTE,
  };
}

function fakePlatform(initial = baseStatus()) {
  let status = initial;
  const enrolls: MemoryLeaseEnrollRequest[] = [];
  const released: string[] = [];
  const memoryLeases: NonNullable<IPlatformService["memoryLeases"]> = {
    getStatus: async () => structuredClone(status),
    enroll: async (request) => {
      enrolls.push(request);
      status = { ...status, engines: [...status.engines, { id: "ext-aaaaaaaaaaaa", label: request.label, runtime: request.runtime, baseUrl: "http://127.0.0.1:11434", unloadMethod: "ollama-keep-alive", hasStartCommand: false, startedByOrvlet: false, rank: 1, boundary: "grace-period" }] };
      return structuredClone(status);
    },
    updateEnrollment: async () => structuredClone(status),
    unenroll: async () => structuredClone(status),
    updateSettings: async () => structuredClone(status),
    hold: async () => structuredClone(status),
    release: async (leaseId) => {
      released.push(leaseId);
      status = { ...status, leases: [], waiters: [] };
      return structuredClone(status);
    },
    startEngine: async () => structuredClone(status),
    onStatusChanged: () => () => {},
  };
  return { platform: { memoryLeases } as unknown as IPlatformService, enrolls, released };
}

const ollama = { templateId: "ollama", name: "Ollama", baseUrl: "http://127.0.0.1:11434/v1", apiType: "openai-chat-completions", runtime: "ollama", modelIds: [], models: [], notes: [], manageable: true } as unknown as LocalRuntimeStatus;

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function byTestId(testId: string): HTMLElement {
  const element = testDom.window.document.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
  assert.ok(element, `missing ${testId}`);
  return element;
}

test("Memory leases shows holders, reasons and unleased holders, enrolls on click and releases a Hold", async () => {
  const fake = fakePlatform();
  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(<TestProviders platform={fake.platform}><MemoryLeaseBrokerGroup runtimes={[ollama]} /></TestProviders>));
  await flush();
  const text = container.textContent ?? "";
  assert.match(text, /Memory leases/u);
  assert.match(byTestId("memory-leases-waiter").textContent ?? "", /held by the Hold "Video export"/u);
  assert.match(byTestId("memory-leases-unleased").textContent ?? "", /llama-server \(pid 4242\)/u);
  assert.match(text, /Report only: Orvlet never stops these processes/u);
  assert.match(text, /1 handoffs, 1 drains/u);
  assert.match(byTestId("memory-leases-events").textContent ?? "", /#7 .*release Ollama qwen 20\.0 GB→1\.0 GB/u);
  assert.match(text, /physical-footprint measurements/u);
  assert.equal(fake.enrolls.length, 0, "nothing is enrolled automatically");

  await act(async () => byTestId("memory-leases-enroll-ollama").click());
  await flush();
  assert.deepEqual(fake.enrolls, [{ label: "Ollama", runtime: "ollama", baseUrl: "http://127.0.0.1:11434/v1" }]);
  assert.match(byTestId("memory-leases-engines").textContent ?? "", /2\. Ollama/u);

  await act(async () => byTestId("memory-leases-release").click());
  await flush();
  assert.deepEqual(fake.released, [HOLD_ID]);
  assert.match(byTestId("memory-leases-holders").textContent ?? "", /No engine holds a lease/u);
  await act(async () => root.unmount());
  container.remove();
});

test("without the platform capability the group renders nothing", async () => {
  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(<PlatformProvider platform={{} as IPlatformService}><MemoryLeaseBrokerGroup runtimes={[]} /></PlatformProvider>));
  assert.equal(container.textContent, "");
  await act(async () => root.unmount());
  container.remove();
});


test("retained managed enrollment shows unavailable reason and offers no Start after pending/deleted build", async () => {
  for (const reason of ["Removal is incomplete. Retry Remove first.", "This build was removed. Update the enrollment after reinstalling."]) {
    const status = baseStatus();
    const fake = fakePlatform({ ...status, engines: [{ id: "ext-aaaaaaaaaaaa", label: "Managed llama.cpp", runtime: "llama.cpp", unloadMethod: "none", hasStartCommand: false, startCommandUnavailableReason: reason, startedByOrvlet: false, rank: 1, boundary: "idle-signal" }] });
    const container = testDom.window.document.createElement("div");
    testDom.window.document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(<TestProviders platform={fake.platform}><MemoryLeaseBrokerGroup runtimes={[]} /></TestProviders>));
      await flush();
      const list = byTestId("memory-leases-engines");
      assert.ok(list.textContent!.includes(reason));
      assert.equal([...list.querySelectorAll("button")].some((button) => button.textContent?.trim() === "Start"), false);
      assert.ok(list.textContent!.includes("Managed llama.cpp"), "enrollment remains visible");
    } finally { await act(async () => root.unmount()); container.remove(); }
  }
});
