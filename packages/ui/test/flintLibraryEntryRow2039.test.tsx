// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/flintLibraryEntryRow2039.test.tsx
// Ledger rows 2039 and 2131: the Flint library entry, its hardware gate and its pinned revision
// (specs/flint-model-library.md).
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import {
  FLINT_DOWNLOAD_BYTES,
  FLINT_MIN_UNIFIED_MEMORY_BYTES,
  FLINT_PINNED_REVISION,
  FLINT_REPOSITORY,
  evaluateFlintGate,
  flintDownloadRequest,
  isPinnedFlintRevision,
} from "@orvlet/shared";
import { ServiceProvider } from "../src/hooks/useServices.js";

const GIB = 1024 ** 3;

test("the gate passes only Apple Silicon Macs with at least 48 GB and explains each refusal", () => {
  assert.equal(evaluateFlintGate({ memoryTotalBytes: 128 * GIB, platform: "darwin", architecture: "arm64" }).state, "available");
  assert.equal(evaluateFlintGate({ memoryTotalBytes: 48 * GIB, platform: "darwin", architecture: "arm64" }).state, "available");
  // A 48 GB Mac can report slightly less than 48 GiB; a 36 GB Mac is far below.
  assert.equal(evaluateFlintGate({ memoryTotalBytes: 48 * GIB - 0.2 * GIB, platform: "darwin", architecture: "arm64" }).state, "available");
  const small = evaluateFlintGate({ memoryTotalBytes: 36 * GIB, platform: "darwin", architecture: "arm64" });
  assert.equal(small.state, "unavailable");
  assert.match(small.reasons[0]!.message, /at least 48 GB of unified memory.*This Mac has 36 GB/u);
  const intel = evaluateFlintGate({ memoryTotalBytes: 64 * GIB, platform: "darwin", architecture: "x64" });
  assert.equal(intel.state, "unavailable");
  assert.match(intel.reasons[0]!.message, /Apple Silicon/u);
  assert.equal(evaluateFlintGate({ memoryTotalBytes: 64 * GIB, platform: "linux", architecture: "arm64" }).state, "unavailable");
  assert.equal(evaluateFlintGate({}).state, "unknown", "no facts is unknown, not a pass");
  assert.equal(FLINT_MIN_UNIFIED_MEMORY_BYTES, 48 * GIB);
});

test("the download request names the one pinned revision and nothing else", () => {
  const request = flintDownloadRequest();
  assert.deepEqual(request, { source: "huggingface", repository: "RecursiveSI/flint-int4", format: "mlx", revision: "3b93f9053b530488405ae9fca51d4900d6ce21f0" });
  assert.match(FLINT_PINNED_REVISION, /^[0-9a-f]{40}$/u);
  assert.equal(isPinnedFlintRevision({ repository: FLINT_REPOSITORY, revision: FLINT_PINNED_REVISION }), true);
  assert.equal(isPinnedFlintRevision({ repository: FLINT_REPOSITORY, revision: "main" }), false);
  assert.equal(isPinnedFlintRevision({ repository: "other/flint-int4", revision: FLINT_PINNED_REVISION }), false);
  assert.ok(FLINT_DOWNLOAD_BYTES > 20 * GIB);
});

async function renderEntry(props: { memoryTotalBytes: number | undefined; hardware?: { platform?: string; architecture?: string }; models?: unknown[]; downloads?: unknown[] }, startDownload: (request: unknown) => Promise<unknown>) {
  const window = testDom.window;
  const { createRoot } = await import("react-dom/client");
  const { FlintLibraryEntry } = await import("../src/settings/model-library/FlintLibraryEntry.js");
  const container = window.document.createElement("div");
  window.document.body.appendChild(container);
  const root = createRoot(container);
  let started = 0;
  await act(async () =>
    root.render(
      createElement(
        ServiceProvider,
        { services: { providerSettingsService: { startOrvletEngineDownload: startDownload } } as never },
        createElement(FlintLibraryEntry, {
          models: (props.models ?? []) as never,
          downloads: (props.downloads ?? []) as never,
          memoryTotalBytes: props.memoryTotalBytes,
          hardware: props.hardware ?? { platform: "darwin", architecture: "arm64" },
          onDownloadStarted: () => void (started += 1),
        }),
      ),
    ),
  );
  return {
    container,
    started: () => started,
    cleanup: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

test("a 128 GB Mac can download the pinned build, and the request carries the pinned revision", async () => {
  const requests: unknown[] = [];
  const view = await renderEntry({ memoryTotalBytes: 128 * GIB }, async (request) => {
    requests.push(request);
    return {};
  });
  try {
    const entry = view.container.querySelector<HTMLElement>('[data-testid="flint-library-entry"]')!;
    assert.equal(entry.dataset.gate, "available");
    assert.match(entry.textContent ?? "", /Pinned revision 3b93f905/u);
    const button = view.container.querySelector<HTMLButtonElement>('[data-testid="flint-download"]')!;
    assert.equal(button.disabled, false);
    await act(async () => button.click());
    assert.deepEqual(requests, [flintDownloadRequest()]);
    assert.equal(view.started(), 1);
  } finally {
    await view.cleanup();
  }
});

test("a 36 GB Mac sees why Flint is unavailable and cannot start the download", async () => {
  let calls = 0;
  const view = await renderEntry({ memoryTotalBytes: 36 * GIB }, async () => {
    calls += 1;
    return {};
  });
  try {
    const entry = view.container.querySelector<HTMLElement>('[data-testid="flint-library-entry"]')!;
    assert.equal(entry.dataset.gate, "unavailable");
    assert.match(view.container.querySelector('[data-testid="flint-unavailable"]')!.textContent ?? "", /unavailable on this Mac \(36 GB\)[\s\S]*at least 48 GB of unified memory/u);
    const button = view.container.querySelector<HTMLButtonElement>('[data-testid="flint-download"]')!;
    assert.equal(button.disabled, true);
    await act(async () => button.click());
    assert.equal(calls, 0);
  } finally {
    await view.cleanup();
  }
});

test("a failed download (for example an unavailable pinned revision) is shown and nothing else is tried", async () => {
  let calls = 0;
  const view = await renderEntry({ memoryTotalBytes: 64 * GIB }, async () => {
    calls += 1;
    throw new Error("The pinned revision 3b93f905 of RecursiveSI/flint-int4 is not available. Orvlet will not use another revision.");
  });
  try {
    await act(async () => view.container.querySelector<HTMLButtonElement>('[data-testid="flint-download"]')!.click());
    assert.equal(calls, 1);
    assert.match(view.container.querySelector('[data-testid="flint-download-error"]')!.textContent ?? "", /will not use another revision/u);
    assert.equal(view.started(), 0);
  } finally {
    await view.cleanup();
  }
});

test("unknown memory keeps the download off, and an installed or running download disables it", async () => {
  const unknown = await renderEntry({ memoryTotalBytes: undefined, hardware: {} }, async () => ({}));
  try {
    assert.ok(unknown.container.querySelector('[data-testid="flint-unknown"]'));
    assert.equal(unknown.container.querySelector<HTMLButtonElement>('[data-testid="flint-download"]')!.disabled, true);
  } finally {
    await unknown.cleanup();
  }
  const running = await renderEntry(
    { memoryTotalBytes: 128 * GIB, downloads: [{ source: "huggingface", repository: FLINT_REPOSITORY, phase: "downloading" }] },
    async () => ({}),
  );
  try {
    assert.equal(running.container.querySelector<HTMLButtonElement>('[data-testid="flint-download"]')!.disabled, true);
    assert.match(running.container.textContent ?? "", /In Downloads/u);
  } finally {
    await running.cleanup();
  }
});

test("row 2188: M2/M3/M4 Max with 48 GB or more load with a labelled slower-speed notice, not a refusal", async () => {
  const { evaluateFlintGate: gate, flintSpeedClass } = await import("@orvlet/shared");
  for (const chip of ["Apple M2 Max", "Apple M3 Max", "Apple M4 Max"]) {
    const verdict = gate({ memoryTotalBytes: 48 * GIB, platform: "darwin", architecture: "arm64", chipName: chip });
    assert.equal(verdict.state, "available", chip);
    assert.match(verdict.notice ?? "", /native non-resident decode path.*slower/u, chip);
  }
  for (const chip of ["Apple M4 Pro", "Apple M5 Pro", "Apple M5 Max"]) {
    assert.equal(gate({ memoryTotalBytes: 64 * GIB, platform: "darwin", architecture: "arm64", chipName: chip }).notice, undefined, chip);
  }
  assert.equal(gate({ memoryTotalBytes: 36 * GIB, platform: "darwin", architecture: "arm64", chipName: "Apple M3 Max" }).state, "unavailable", "memory still gates");
  assert.equal(flintSpeedClass(undefined), "unknown");
  const view = await renderEntry({ memoryTotalBytes: 48 * GIB, hardware: { platform: "darwin", architecture: "arm64", chipName: "Apple M3 Max" } as never }, async () => ({}));
  try {
    assert.match(view.container.querySelector('[data-testid="flint-slower-notice"]')?.textContent ?? "", /Slower on this Mac/u);
    assert.equal(view.container.querySelector<HTMLButtonElement>('[data-testid="flint-download"]')!.disabled, false);
  } finally {
    await view.cleanup();
  }
});
