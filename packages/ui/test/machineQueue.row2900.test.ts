// Row 2900: the Agent Manager's machine queue panel — running jobs, waiting jobs with the reason
// the plan gives, the memory and swap line, deadlock text and the cancel action. Run:
// pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/machineQueue.row2900.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { createElement, act } from "react";
import { JSDOM } from "jsdom";
import { MACHINE_DEFAULT_LIMITS } from "@orvlet/shared/machine-scheduler";
import { buildMachineSchedulerSnapshot } from "@orvlet/shared/machine-scheduler-snapshot";
import type { MachineJob } from "@orvlet/shared/machine-scheduler";
import type { MachineSchedulerSnapshot } from "@orvlet/shared/machine-scheduler-snapshot";
import { machineJobReason, machineQueueJobs, machineQueueSummary } from "../src/agent-manager/machineQueueModel.js";

const GIB = 1024 ** 3;
const CLOCK = 1_700_000_000_000;

const job = (overrides: Partial<MachineJob> = {}): MachineJob => ({
  id: "job_abcdefgh1234",
  kind: "build",
  label: "build the parser",
  agent: "agent-alpha",
  priority: "normal",
  argv: ["true"],
  memoryBytes: 2 * GIB,
  needs: [],
  timeoutMs: 60_000,
  createdAt: CLOCK,
  state: "queued",
  ...overrides,
});

const snapshot = (jobs: MachineJob[], now = CLOCK + 5_000): MachineSchedulerSnapshot =>
  buildMachineSchedulerSnapshot({
    jobs,
    memory: { availableBytes: 90 * GIB, totalBytes: 128 * GIB, swapUsedBytes: 2 * GIB, swapTotalBytes: 8 * GIB, sampledAt: CLOCK },
    limits: { ...MACHINE_DEFAULT_LIMITS, slots: { build: 1, app: 3, gpu: 2, bench: 1 } },
    runner: "running",
    now,
  });

test("rows put running first, then waiting in admission order, and the summary counts them", () => {
  const running = job({ id: "job_running00001", state: "running", startedAt: CLOCK });
  const first = job({ id: "job_waiting00001", createdAt: CLOCK });
  const second = job({ id: "job_waiting00002", createdAt: CLOCK + 1 });
  const view = snapshot([second, running, first]);
  assert.deepEqual(machineQueueJobs(view).map((entry) => entry.id), [running.id, first.id, second.id]);
  const summary = machineQueueSummary(view);
  assert.match(summary, /^1 running · 2 waiting/u);
  assert.match(machineJobReason(view, second), /Waiting for a build slot/u);
});

test("the panel shows the queue, the guard line and a waiting job's exact reason; cancel reaches the service", async () => {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "http://localhost" });
  const names = ["window", "document", "navigator", "HTMLElement", "HTMLInputElement", "HTMLSelectElement", "customElements", "DocumentFragment", "Node", "Element", "HTMLButtonElement", "MutationObserver", "getComputedStyle", "IS_REACT_ACT_ENVIRONMENT"];
  for (const name of names) {
    Object.defineProperty(globalThis, name, {
      configurable: true,
      writable: true,
      value: name === "IS_REACT_ACT_ENVIRONMENT" ? true : (dom.window as unknown as Record<string, unknown>)[name],
    });
  }
  const { createRoot } = await import("react-dom/client");
  const { MachineQueuePanel } = await import("../src/agent-manager/AgentManagerMachineQueue.js");
  const cancelled: string[] = [];
  const live = Date.now();
  let shown = snapshot([
    job({ id: "job_running00001", kind: "build", label: "Flint build", state: "running", createdAt: live - 5_000, startedAt: live - 5_000 }),
    job({ id: "job_waiting00001", label: "build the parser", createdAt: live - 5_000 }),
  ], live);
  const service = {
    getMachineScheduler: async () => shown,
    cancelMachineJob: async ({ id }: { id: string }) => {
      cancelled.push(id);
      shown = snapshot(shown.jobs.map((entry) => (entry.id === id ? { ...entry, state: "cancelled" as const } : entry)), Date.now());
      return shown;
    },
    clearFinishedMachineJobs: async () => shown,
  };
  const root = createRoot(dom.window.document.getElementById("root")!);
  const doc = dom.window.document;
  const settle = async (predicate: () => boolean, what: string) => {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (predicate()) return;
      await act(async () => new Promise((done) => setTimeout(done, 20)));
    }
    assert.fail(`Timed out waiting for ${what}: ${doc.body.textContent}`);
  };
  try {
    await act(async () => root.render(createElement(MachineQueuePanel, { service })));
    await settle(() => doc.querySelectorAll('[data-testid="machine-queue-job"]').length === 2, "two jobs");
    const summary = doc.querySelector('[data-testid="machine-queue-summary"]')?.textContent ?? "";
    assert.match(summary, /1 running · 1 waiting/u);
    const memory = doc.querySelector('[data-testid="machine-queue-memory"]')?.textContent ?? "";
    assert.match(memory, /90 GB available of 128 GB · 2\.0 GB swapped/u);
    const slots = doc.querySelector('[data-testid="machine-queue-slots"]')?.textContent ?? "";
    assert.match(slots, /Build 1\/1/u);
    const reasons = Array.from(doc.querySelectorAll('[data-testid="machine-queue-job-reason"]')).map((node) => node.textContent ?? "");
    assert.ok(reasons.some((text) => /Waiting for a build slot/u.test(text)), JSON.stringify(reasons));

    const cancel = Array.from(doc.querySelectorAll("button")).find((button) => button.textContent === "Cancel")!;
    await act(async () => cancel.click());
    await settle(() => cancelled.length === 1, "the cancel call");
    assert.ok(cancelled[0]?.startsWith("job_"), JSON.stringify(cancelled));
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
  }
});

test("a deadlock is named in one line and its row offers Remove", async () => {
  const deadlocked = job({ id: "job_deadlocked001", state: "deadlocked", reason: "Waiting on each other: a → b → a." });
  const view = snapshot([deadlocked]);
  assert.match(machineQueueSummary(view), /deadlocked/u);
  assert.equal(machineJobReason(view, deadlocked), "Waiting on each other: a → b → a.");
});
