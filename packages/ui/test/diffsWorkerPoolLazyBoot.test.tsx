import "./domGlobals.js";
// Run with: cd packages/ui && pnpm exec tsx --test test/diffsWorkerPoolLazyBoot.test.tsx
// Lazy-boot DiffsWorkerPoolProvider (specs/diff-review.md): spawns 0 Web Workers on initial mount,
// initializes lazily on the first diff/code consumer request, reuses one pool per window, and
// terminates workers cleanly on unmount.
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { useWorkerPool } from "@pierre/diffs/react";
import {
  DiffsWorkerPoolProvider,
  useDiffsWorkerPool,
} from "../src/root/DiffsWorkerPoolProvider.js";
import { StoreProvider, useOrvletStore } from "../src/store/StoreProvider.js";
import { testDom } from "./domGlobals.js";

const noopBroadcastService = {
  broadcast: () => {},
  onMessage: () => ({ dispose: () => {} }),
} as unknown as Parameters<typeof StoreProvider>[0]["broadcastService"];

class FakeWorker {
  readonly listeners = new Map<string, Set<(event: { data: unknown }) => void>>();
  terminated = false;
  posted: unknown[] = [];

  addEventListener(type: string, listener: (event: { data: unknown }) => void): void {
    const set = this.listeners.get(type) ?? new Set();
    set.add(listener);
    this.listeners.set(type, set);
  }

  removeEventListener(type: string, listener: (event: { data: unknown }) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  postMessage(message: { id?: string; type?: string }): void {
    this.posted.push(message);
    if (this.terminated) return;
    if (message?.type === "initialize" || message?.type === "set-render-options") {
      queueMicrotask(() => {
        if (this.terminated) return;
        for (const listener of this.listeners.get("message") ?? []) {
          listener({
            data: {
              id: message.id,
              type: "success",
              requestType: message.type,
            },
          });
        }
      });
    }
  }

  terminate(): void {
    this.terminated = true;
    this.listeners.clear();
  }
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("DiffsWorkerPoolProvider spawns 0 workers on initial mount and theme changes before any consumer requests it", async () => {
  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.appendChild(container);
  const root = createRoot(container);
  const spawned: FakeWorker[] = [];
  let observedContextPool: unknown = "unset";
  let setThemeFn: (() => void) | null = null;

  function IdleShell() {
    observedContextPool = useWorkerPool();
    const setCodePreviewSettings = useOrvletStore((state) => state.setCodePreviewSettings);
    setThemeFn = () =>
      setCodePreviewSettings({
        lightTheme: "github-light-default",
        darkTheme: "github-dark-default",
      });
    return <div data-testid="idle-shell">No diffs open</div>;
  }

  try {
    await act(async () => {
      root.render(
        <StoreProvider broadcastService={noopBroadcastService}>
          <DiffsWorkerPoolProvider
            poolSize={2}
            workerFactory={() => {
              const worker = new FakeWorker();
              spawned.push(worker);
              return worker as unknown as Worker;
            }}
          >
            <IdleShell />
          </DiffsWorkerPoolProvider>
        </StoreProvider>,
      );
    });
    await wait(50);

    assert.equal(spawned.length, 0, "0 workers spawned at cold launch");
    assert.equal(observedContextPool, undefined, "context pool stays undefined while idle");

    // Changing code preview theme while no diff consumer is mounted must not boot workers.
    await act(async () => {
      setThemeFn?.();
    });
    await wait(50);
    assert.equal(spawned.length, 0, "theme update while idle still spawns 0 workers");
  } finally {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  }
});

test("DiffsWorkerPoolProvider skips booting for disabled consumers, boots lazily on first active consumer request, reuses the pool, and disposes cleanly on unmount", async () => {
  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.appendChild(container);
  const root = createRoot(container);
  const spawned: FakeWorker[] = [];
  const poolsSeen: unknown[] = [];

  function Consumer({ disabled = false, label }: { disabled?: boolean; label: string }) {
    const pool = useDiffsWorkerPool({ disabled });
    poolsSeen.push(pool);
    return <div data-testid={label}>{pool ? "ready" : "none"}</div>;
  }

  function Harness({
    showDisabled,
    showFirst,
    showSecond,
  }: {
    showDisabled: boolean;
    showFirst: boolean;
    showSecond: boolean;
  }) {
    return (
      <StoreProvider broadcastService={noopBroadcastService}>
        <DiffsWorkerPoolProvider
          poolSize={2}
          workerFactory={() => {
            const worker = new FakeWorker();
            spawned.push(worker);
            return worker as unknown as Worker;
          }}
        >
          {showDisabled ? <Consumer disabled label="disabled-consumer" /> : null}
          {showFirst ? <Consumer label="first-consumer" /> : null}
          {showSecond ? <Consumer label="second-consumer" /> : null}
        </DiffsWorkerPoolProvider>
      </StoreProvider>
    );
  }

  try {
    // 1. Disabled consumer does not boot workers.
    await act(async () => {
      root.render(<Harness showDisabled={true} showFirst={false} showSecond={false} />);
    });
    await wait(50);
    assert.equal(spawned.length, 0, "disabled consumer spawns 0 workers");
    assert.equal(container.querySelector('[data-testid="disabled-consumer"]')?.textContent, "none");

    // 2. First active consumer lazily boots the pool immediately on first render.
    poolsSeen.length = 0;
    await act(async () => {
      root.render(<Harness showDisabled={false} showFirst={true} showSecond={false} />);
    });
    assert.equal(container.querySelector('[data-testid="first-consumer"]')?.textContent, "ready");
    const firstPool = poolsSeen.find(Boolean);
    assert.ok(firstPool, "first consumer receives a live WorkerPoolManager synchronously");

    // Wait for WorkerPoolManager async initialization to invoke workerFactory.
    const deadline = Date.now() + 5_000;
    while (spawned.length < 2 && Date.now() < deadline) {
      await wait(15);
    }
    assert.equal(spawned.length, 2, "pool spawns poolSize workers lazily on first consumer request");

    // 3. Second consumer reuses the exact same pool without spawning additional workers.
    poolsSeen.length = 0;
    await act(async () => {
      root.render(<Harness showDisabled={false} showFirst={true} showSecond={true} />);
    });
    await wait(50);
    assert.equal(spawned.length, 2, "second consumer spawns 0 extra workers");
    for (const seen of poolsSeen) {
      assert.equal(seen, firstPool, "all consumers share the single per-window pool instance");
    }

    // 4. Unmounting the provider terminates every worker cleanly.
    await act(async () => {
      root.unmount();
    });
    assert.equal(spawned.every((worker) => worker.terminated), true, "all workers terminated on unmount");
  } finally {
    container.remove();
  }
});
