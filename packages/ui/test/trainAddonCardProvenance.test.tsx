// Python add-on card (specs/train-and-export.md, "Selection provenance and restart"): the recorded
// SHA-256 prefix is shown next to the chosen interpreter, and a changed interpreter's problem is
// shown as an alert while the choice stays visible.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IPlatformService, TrainingResult, TrainingStateView } from "@orvlet/shared";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { TrainAddonCard } from "../src/settings/model-library/TrainAddonCard.js";

const SHA = "3f9a0c1d2e4b5a6978877665544332211000ffeeddccbbaa9988776655443322";

function state(addon: Partial<TrainingStateView["addon"]>): TrainingStateView {
  return {
    addon: { managed: false, managedPath: "/data/training/python", ...addon },
    jobs: [],
    adapters: [],
    converterAvailable: false,
    engineAvailable: false,
    modelsDirectory: "/models",
  } as unknown as TrainingStateView;
}

const assessment = {
  python: "3.12.15",
  executable: "/opt/python/bin/python3",
  training: { ok: true },
  ggufConversion: { ok: false, reason: "no torch" },
  packages: { "mlx-lm": "0.31.3" },
};

async function render(view: TrainingStateView): Promise<{ container: HTMLElement; unmount: () => void }> {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const platform = { selectFile: async () => null } as unknown as IPlatformService;
  const call = async (): Promise<TrainingResult> => ({ ok: true });
  await act(async () =>
    root.render(
      <PlatformProvider platform={platform}>
        <TrainAddonCard state={view} call={call} />
      </PlatformProvider>,
    ),
  );
  return { container, unmount: () => act(() => root.unmount()) };
}

test("the chosen interpreter shows its recorded SHA-256 prefix", async () => {
  const { container, unmount } = await render(
    state({ python: "/opt/python/bin/python3", assessment, provenance: { realPath: "/opt/python/bin/python3.12", sha256: SHA, size: 52_000, version: "3.12.15" } } as never),
  );
  try {
    const line = container.querySelector('[data-testid="train-addon-python"]')?.textContent ?? "";
    assert.match(line, /\/opt\/python\/bin\/python3/u);
    assert.match(line, /Python 3\.12\.15/u);
    assert.match(line, new RegExp(`SHA-256 ${SHA.slice(0, 12)}`, "u"));
    assert.ok(!line.includes(SHA.slice(0, 13)), "only the 12-digit prefix is shown");
    assert.equal(container.querySelector('[role="alert"]'), null);
  } finally {
    unmount();
  }
});

test("a changed interpreter keeps the choice visible and shows the problem as an alert", async () => {
  const problem = `The selected Python /opt/python/bin/python3 changed since you chose it (it was Python 3.12.15, SHA-256 ${SHA.slice(0, 12)}; it is now 0123456789ab). Choose it again to confirm it.`;
  const { container, unmount } = await render(
    state({ python: "/opt/python/bin/python3", problem, provenance: { realPath: "/opt/python/bin/python3.12", sha256: SHA, size: 52_000, version: "3.12.15" } } as never),
  );
  try {
    const alert = container.querySelector('[role="alert"]');
    assert.equal(alert?.textContent, problem);
    assert.match(container.querySelector('[data-testid="train-addon-python"]')?.textContent ?? "", /SHA-256 3f9a0c1d2e4b/u);
    assert.equal(container.querySelector('[data-testid="train-addon-capabilities"]'), null, "no capabilities are claimed for a changed interpreter");
  } finally {
    unmount();
  }
});

test("a choice without a record shows no SHA-256", async () => {
  const { container, unmount } = await render(state({ python: "/opt/python/bin/python3", assessment } as never));
  try {
    assert.ok(!(container.querySelector('[data-testid="train-addon-python"]')?.textContent ?? "").includes("SHA-256"));
  } finally {
    unmount();
  }
});
