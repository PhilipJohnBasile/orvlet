import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act, useCallback, useState } from "react";
import { createRoot } from "react-dom/client";
import type {
  IProviderSettingsService,
  IServiceAccessor,
  OrvletEngineMonitorView,
} from "@orvlet/services";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { useEngineMonitorPolling } from "../src/settings/model-library/useEngineMonitorPolling.js";
import { EngineResourceHudHost } from "../src/settings/model-library/EngineResourceHud.js";
import {
  closeEngineResourceHud,
  getEngineResourceHudState,
  openEngineResourceHud,
} from "../src/settings/model-library/engineResourceHudState.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((accept, refuse) => {
    resolve = accept;
    reject = refuse;
  });
  return { promise, resolve, reject };
}
const sample = (version: string) =>
  ({ state: { process: "stopped", generation: 1, version } }) as OrvletEngineMonitorView;
type MonitorService = Pick<IProviderSettingsService, "getOrvletEngineMonitor">;

function Probe({ service, visible }: { service: MonitorService; visible: boolean }) {
  const [value, setValue] = useState<string>();
  const [error, setError] = useState<string>();
  const onRead = useCallback((view: OrvletEngineMonitorView) => {
    setValue(view.state.version);
    setError(undefined);
  }, []);
  const onError = useCallback((cause: unknown) => setError(String(cause)), []);
  const refresh = useEngineMonitorPolling({
    service,
    enabled: visible && !error,
    intervalMs: 60_000,
    logLimit: 300,
    onRead,
    onError,
  });
  return (
    <div>
      <span data-testid="value">{value}</span>
      <span data-testid="error">{error}</span>
      <button onClick={refresh}>Refresh</button>
      <button onClick={() => setError(undefined)}>Retry</button>
    </div>
  );
}
const container = () => testDom.window.document.getElementById("root")!;
const flush = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

// Exercises the exact production polling hook used by both consumer surfaces; no native Engine is started.
test("monitor replacement serializes transport and rejects the old service response", async () => {
  const first = deferred<OrvletEngineMonitorView>(),
    second = deferred<OrvletEngineMonitorView>();
  let firstReads = 0,
    secondReads = 0;
  const one: MonitorService = {
    getOrvletEngineMonitor: () => {
      firstReads++;
      return first.promise;
    },
  };
  const two: MonitorService = {
    getOrvletEngineMonitor: () => {
      secondReads++;
      return second.promise;
    },
  };
  const root = createRoot(container());
  try {
    await act(async () => root.render(<Probe service={one} visible />));
    assert.equal(firstReads, 1);
    await act(async () => root.render(<Probe service={two} visible />));
    assert.equal(secondReads, 0, "replacement waits for the old transport to settle");
    await act(async () => first.resolve(sample("obsolete")));
    await flush();
    assert.equal(container().querySelector("[data-testid=value]")?.textContent, "");
    assert.equal(secondReads, 1);
    await act(async () => second.resolve(sample("current")));
    assert.equal(container().querySelector("[data-testid=value]")?.textContent, "current");
  } finally {
    await act(async () => root.unmount());
  }
});

test("hidden monitor ignores a delayed rejection and admits a fresh read when shown", async () => {
  const pending = deferred<OrvletEngineMonitorView>();
  let reads = 0;
  const service: MonitorService = {
    getOrvletEngineMonitor: () =>
      ++reads === 1 ? pending.promise : Promise.resolve(sample("fresh")),
  };
  const root = createRoot(container());
  try {
    await act(async () => root.render(<Probe service={service} visible />));
    await act(async () => root.render(<Probe service={service} visible={false} />));
    await act(async () => pending.reject(Error("retired read")));
    assert.equal(container().querySelector("[data-testid=error]")?.textContent, "");
    assert.equal(reads, 1);
    await act(async () => root.render(<Probe service={service} visible />));
    await flush();
    assert.equal(reads, 2);
    assert.equal(container().querySelector("[data-testid=value]")?.textContent, "fresh");
  } finally {
    await act(async () => root.unmount());
  }
});

test("refresh is coalesced behind one read and a failed read waits for explicit Retry", async () => {
  const first = deferred<OrvletEngineMonitorView>(),
    second = deferred<OrvletEngineMonitorView>();
  let reads = 0;
  const service: MonitorService = {
    getOrvletEngineMonitor: () => {
      reads++;
      return reads === 1
        ? first.promise
        : reads === 2
          ? second.promise
          : Promise.resolve(sample("retry"));
    },
  };
  const root = createRoot(container());
  const click = (label: string) =>
    [...container().querySelectorAll("button")]
      .find((button) => button.textContent === label)!
      .click();
  try {
    await act(async () => root.render(<Probe service={service} visible />));
    await act(async () => {
      click("Refresh");
      click("Refresh");
    });
    assert.equal(reads, 1);
    await act(async () => first.resolve(sample("first")));
    assert.equal(reads, 2, "two queued refreshes make one follow-up read");
    await act(async () => {
      click("Refresh");
      second.reject(Error("monitor failed"));
    });
    await flush();
    assert.match(
      container().querySelector("[data-testid=error]")?.textContent ?? "",
      /monitor failed/u,
    );
    assert.equal(reads, 2, "a queued refresh cannot automatically retry a failure");
    await act(async () => click("Retry"));
    await flush();
    assert.equal(reads, 3);
    assert.equal(container().querySelector("[data-testid=value]")?.textContent, "retry");
  } finally {
    await act(async () => root.unmount());
  }
});

for (const outcome of ["success", "failure"] as const) {
  test(`production HUD drops a delayed ${outcome} across a batched close and reopen`, async () => {
    closeEngineResourceHud();
    const first = deferred<OrvletEngineMonitorView>(),
      second = deferred<OrvletEngineMonitorView>();
    let reads = 0;
    const services = {
      providerSettingsService: {
        getOrvletEngineMonitor: () => (++reads === 1 ? first.promise : second.promise),
      },
    } as unknown as IServiceAccessor;
    const root = createRoot(container());
    try {
      openEngineResourceHud();
      await act(async () =>
        root.render(
          <ServiceProvider services={services}>
            <EngineResourceHudHost />
          </ServiceProvider>,
        ),
      );
      assert.equal(reads, 1);
      const seed = sample("new lifetime");
      await act(async () => {
        closeEngineResourceHud();
        openEngineResourceHud(seed);
      });
      assert.equal(reads, 1, "fresh HUD waits for the old transport");
      await act(async () =>
        outcome === "success"
          ? first.resolve(sample("old lifetime"))
          : first.reject(Error("obsolete failure")),
      );
      await flush();
      assert.equal(getEngineResourceHudState().view, seed);
      assert.equal(getEngineResourceHudState().error, undefined);
      assert.equal(reads, 2);
      await act(async () => second.resolve(sample("current read")));
      assert.equal(getEngineResourceHudState().view?.state.version, "current read");
    } finally {
      await act(async () => root.unmount());
      closeEngineResourceHud();
    }
  });
}
