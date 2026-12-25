// specs/onboarding.md "Runtime and first local model": the real Your Mac step (`FirstModelStep` with the
// real `useFirstModelSetup`) over a scripted provider settings service. Covers the first-run stream:
// "Ready now on this Mac" (rank 5), free disk and checking state (rank 13), download feedback (rank 14), smaller-model choice and
// licence line (rank 37).
// Run: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/firstModelSetup.firstRun.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { FirstModelStep } from "../src/onboarding/FirstModelCard.js";
import { findReadyLocalModels } from "../src/onboarding/firstModelLocalChoices.js";
import { FIRST_MODEL_CATALOG } from "@orvlet/shared/first-model-recommendation";
import {
  clearPendingComposerModelHandoff,
  COMPOSER_MODEL_HANDOFF_EVENT,
  peekPendingComposerModelHandoff,
} from "../src/lib/composerModelHandoff.js";

const GB = 1000 ** 3;
const OLLAMA_URL = "http://127.0.0.1:11434/v1";

type Calls = Record<string, unknown[][]>;

function ollamaRuntime(models: Array<{ modelId: string; kind?: "chat" | "embedding" }>) {
  return {
    templateId: "ollama",
    name: "Ollama",
    baseUrl: OLLAMA_URL,
    apiType: "openai-chat-completions",
    runtime: "ollama",
    modelIds: models.map((model) => model.modelId),
    models: models.map((model) => ({ modelId: model.modelId, kind: model.kind ?? "chat" })),
    notes: [],
    manageable: false,
  };
}

/** A provider settings service whose provider view follows the ensure-ready helper's writes. */
function scriptedService(overrides: Record<string, unknown> = {}) {
  const calls: Calls = {};
  const record = (name: string, args: unknown[]) => {
    (calls[name] ??= []).push(args);
  };
  const providers: Array<Record<string, unknown>> = [];
  const view = () => ({
    providers: providers.map((provider) => ({ ...provider })),
    providerTemplates: [{ templateId: "ollama", config: { api: { baseUrl: OLLAMA_URL } } }],
  });
  const service: Record<string, unknown> = {
    getLocalMachineMemory: async () => ({ totalBytes: 16 * GB, freeDiskBytes: 500 * GB }),
    getOrvletEngineState: async () => ({ process: "stopped" }),
    listOrvletEngineModels: async (...args: unknown[]) => {
      record("listOrvletEngineModels", args);
      return [];
    },
    listOrvletEngineDownloads: async () => [],
    listLocalRuntimes: async (...args: unknown[]) => {
      record("listLocalRuntimes", args);
      return [];
    },
    getView: async () => view(),
    createPersonalProvider: async (input: { templateId: string }) => {
      record("createPersonalProvider", [input]);
      providers.push({
        providerId: "ollama-1",
        templateId: input.templateId,
        enabled: true,
        effectiveConfig: { api: { baseUrl: OLLAMA_URL } },
        models: [],
      });
      return { providerId: "ollama-1", view: view() };
    },
    savePersonalProviderOverlay: async (...args: unknown[]) => {
      record("savePersonalProviderOverlay", args);
      return view();
    },
    addDiscoveredModels: async (providerId: string, runtime: string, models: Array<{ modelId: string }>) => {
      record("addDiscoveredModels", [providerId, runtime, models]);
      const provider = providers.find((entry) => entry.providerId === providerId);
      if (provider) provider.models = models.map((model) => ({ modelId: model.modelId, enabled: true }));
      return view();
    },
    addPersonalModel: async (...args: unknown[]) => {
      record("addPersonalModel", args);
      return view();
    },
    setPersonalModelEnabled: async (...args: unknown[]) => {
      record("setPersonalModelEnabled", args);
      return view();
    },
    ...overrides,
  };
  return { service, calls };
}

async function settle(predicate: () => boolean, label: string) {
  for (let i = 0; i < 200; i++) {
    if (predicate()) return;
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
  }
  assert.fail(`${label}: ${document.getElementById("root")?.textContent?.slice(0, 800) ?? ""}`);
}

async function clickTestId(testId: string) {
  const element = document.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`);
  assert.ok(element, `${testId} is shown`);
  await act(async () => {
    element.dispatchEvent(new testDom.window.MouseEvent("click", { bubbles: true }));
  });
}

async function mountStep(
  service: Record<string, unknown>,
  props: Partial<React.ComponentProps<typeof FirstModelStep>> = {},
): Promise<{ root: Root; done: string[] }> {
  const done: string[] = [];
  const root = createRoot(document.getElementById("root")!);
  await act(async () =>
    root.render(
      <ServiceProvider services={{ providerSettingsService: service } as never}>
        <FirstModelStep
          onDone={() => done.push("done")}
          onCloud={() => done.push("cloud")}
          workspacePath="/tmp/project"
          {...props}
        />
      </ServiceProvider>,
    ),
  );
  return { root, done };
}

test("rank 5: a detected Ollama chat model gets a Use this row that sets it up, hands it to the composer once and closes", async () => {
  clearPendingComposerModelHandoff();
  const { service, calls } = scriptedService({
    listLocalRuntimes: async () => [ollamaRuntime([{ modelId: "llama3.2:3b" }, { modelId: "nomic-embed", kind: "embedding" }])],
  });
  let handoffEvents = 0;
  const onHandoff = () => {
    handoffEvents += 1;
  };
  testDom.window.addEventListener(COMPOSER_MODEL_HANDOFF_EVENT, onHandoff);
  const { root, done } = await mountStep(service);
  try {
    await settle(() => Boolean(document.querySelector('[data-testid="first-model-ready-now"]')), "ready-now list");
    const rows = document.querySelectorAll('[data-testid="first-model-ready-now-row"]');
    assert.equal(rows.length, 1, "only the chat model is offered");
    assert.match(rows[0]!.textContent ?? "", /llama3\.2:3b/u);
    assert.match(rows[0]!.textContent ?? "", /Ollama/u);
    assert.equal(calls.createPersonalProvider, undefined, "nothing is written before the click");
    assert.equal(peekPendingComposerModelHandoff("/tmp/project"), null, "nothing is selected before the click");

    await clickTestId("first-model-use-local");
    await settle(() => done.length > 0, "closed after Use this");
    assert.deepEqual(done, ["done"]);
    assert.equal(calls.createPersonalProvider?.length, 1, "the ensure-ready helper added the Ollama provider");
    assert.equal((calls.createPersonalProvider![0]![0] as { templateId: string }).templateId, "ollama");
    assert.equal(calls.addDiscoveredModels?.length, 1, "the model entry was added");
    const handoff = peekPendingComposerModelHandoff("/tmp/project");
    assert.ok(handoff, "a composer handoff was queued");
    assert.equal(handoff.providerId, "ollama-1");
    assert.equal(handoff.modelId, "llama3.2:3b");
    assert.equal(handoffEvents, 1, "requestComposerModelHandoff ran exactly once");
  } finally {
    testDom.window.removeEventListener(COMPOSER_MODEL_HANDOFF_EVENT, onHandoff);
    await act(async () => root.unmount());
    clearPendingComposerModelHandoff();
  }
});

test("rank 5: with nothing detected only the download offer shows", async () => {
  const { service, calls } = scriptedService({ getOrvletEngineState: async () => ({ process: "stopped" }) });
  const { root } = await mountStep(service);
  try {
    await settle(() => (calls.listLocalRuntimes?.length ?? 0) > 0, "probe ran");
    await settle(() => Boolean(document.querySelector('[data-testid="first-model-get"]')), "download offer");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    assert.equal(document.querySelector('[data-testid="first-model-ready-now"]'), null);
    assert.equal(document.querySelector('[data-testid="first-model-use-local"]'), null);
  } finally {
    await act(async () => root.unmount());
  }
});

test("rank 5: a remote workspace never probes this Mac, and Work offline skips the loopback probe", async () => {
  const remote = scriptedService();
  const first = await mountStep(remote.service, { localHost: false });
  try {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    assert.equal(remote.calls.listLocalRuntimes, undefined, "no loopback probe for a remote workspace");
    assert.equal(remote.calls.listOrvletEngineModels, undefined, "no local engine listing for a remote workspace");
  } finally {
    await act(async () => first.root.unmount());
  }

  const offline = scriptedService();
  const second = await mountStep(offline.service, { offline: true });
  try {
    await settle(() => (offline.calls.listOrvletEngineModels?.length ?? 0) > 0, "engine listed");
    assert.equal(offline.calls.listLocalRuntimes, undefined, "Work offline skips the loopback probe");
  } finally {
    await act(async () => second.root.unmount());
  }
});

test("rank 5: findReadyLocalModels keeps engine chat models and Ollama, LM Studio and Apple Foundation Models chat models only", async () => {
  const found = await findReadyLocalModels({
    listOrvletEngineModels: async () =>
      [
        { id: "orvlet/mlx-community--Qwen3-4B-4bit", name: "Qwen3 4B", kind: "chat" },
        { id: "orvlet/embed", name: "Embedder", kind: "embedding" },
      ] as never,
    listLocalRuntimes: async () =>
      [
        { ...ollamaRuntime([{ modelId: "qwen3:8b" }]) },
        { ...ollamaRuntime([{ modelId: "keyed" }]), templateId: "lm-studio", requiresApiKey: true },
        { ...ollamaRuntime([{ modelId: "apple-on-device" }]), templateId: "apple-foundation-models", baseUrl: "http://127.0.0.1:18090/v1" },
        { ...ollamaRuntime([{ modelId: "other" }]), templateId: "llama-cpp", baseUrl: "http://127.0.0.1:8080/v1" },
      ] as never,
  });
  assert.deepEqual(
    found.map((choice) => `${choice.source}:${choice.label}`),
    ["Orvlet Engine:Qwen3 4B", "Ollama:qwen3:8b", "Apple Foundation Models:apple-on-device"],
  );
});

test("rank 13: low free disk shows the not-enough-disk sentence and no download button, and the free space is shown", async () => {
  const { service } = scriptedService({
    getLocalMachineMemory: async () => ({ totalBytes: 32 * GB, chipName: "Apple M4", freeDiskBytes: 1 * GB }),
  });
  const { root } = await mountStep(service);
  try {
    await settle(() => Boolean(document.querySelector('[data-testid="first-model-sentence"]')), "sentence");
    const sentence = document.querySelector('[data-testid="first-model-sentence"]')?.textContent ?? "";
    assert.match(sentence, /There is not enough free disk space to download a model/u);
    assert.equal(document.querySelector('[data-testid="first-model-get"]'), null, "no download button");
    assert.match(document.querySelector('[data-testid="first-model-machine"]')?.textContent ?? "", /32 GB of memory, 1 GB free on disk/u);
  } finally {
    await act(async () => root.unmount());
  }
});

test("rank 13: while the machine read is unresolved the card says Checking this Mac and offers only Skip", async () => {
  const { service } = scriptedService({ getLocalMachineMemory: () => new Promise(() => {}) });
  const { root } = await mountStep(service);
  try {
    await settle(() => Boolean(document.querySelector('[data-testid="first-model-checking"]')), "checking placeholder");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    assert.match(document.querySelector('[data-testid="first-model-checking"]')?.textContent ?? "", /Checking this Mac…/u);
    assert.equal(document.querySelector('[data-testid="first-model-get"]'), null, "no Get it");
    assert.equal(document.querySelector('[data-testid="first-model-cloud"]'), null, "no cloud button");
    assert.doesNotMatch(document.getElementById("root")?.textContent ?? "", /could not read/u);
    assert.ok(document.querySelector('[data-testid="first-model-skip"]'), "Skip stays available");
  } finally {
    await act(async () => root.unmount());
  }
});

test("rank 13: a rejected machine read shows the could-not-read sentence", async () => {
  const { service } = scriptedService({
    getLocalMachineMemory: async () => {
      throw new Error("no memory read here");
    },
  });
  const { root } = await mountStep(service);
  try {
    await settle(() => Boolean(document.querySelector('[data-testid="first-model-sentence"]')), "sentence after rejection");
    assert.match(document.querySelector('[data-testid="first-model-sentence"]')?.textContent ?? "", /could not read this Mac's memory/u);
  } finally {
    await act(async () => root.unmount());
  }
});

function downloadRecord(overrides: Record<string, unknown> = {}) {
  return {
    id: "dl-1",
    repository: "mlx-community/test",
    revision: "main",
    format: "mlx",
    displayName: "Test",
    license: { id: "apache-2.0" },
    totalBytes: 2 * GB,
    destinationPath: "/tmp/models/test",
    phase: "downloading",
    receivedBytes: 0,
    reusedBytes: 0,
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
  };
}

/** A service whose download list returns `records.current` (null: the record is absent). */
function downloadingService(initial: Record<string, unknown> | null, extra: Record<string, unknown> = {}) {
  const state: { current: Record<string, unknown> | null } = { current: initial };
  const scripted = scriptedService({
    startOrvletEngineDownload: async (...args: unknown[]) => {
      (scripted.calls.startOrvletEngineDownload ??= []).push(args);
      return downloadRecord();
    },
    listOrvletEngineDownloads: async () => (state.current ? [state.current] : []),
    controlOrvletEngineDownload: async (action: string, id: string) => {
      (scripted.calls.controlOrvletEngineDownload ??= []).push([action, id]);
      return downloadRecord({ phase: action === "resume" ? "downloading" : "cancelled" });
    },
    ...extra,
  });
  return { ...scripted, state };
}

async function startDownload(service: Record<string, unknown>) {
  const mounted = await mountStep(service, { pollIntervalMs: 5 });
  await settle(() => {
    const button = document.querySelector<HTMLButtonElement>('[data-testid="first-model-get"]');
    return Boolean(button && !button.disabled);
  }, "Get it enabled");
  await clickTestId("first-model-get");
  return mounted;
}

const progressLine = () => document.querySelector('[data-testid="first-model-progress-line"]')?.textContent ?? "";
const errorText = () => document.querySelector('[data-testid="first-model-error"]')?.textContent ?? "";

test("rank 14: the progress line shows sizes, rate and time left from the engine record, and the verifying phase", async () => {
  const { service, state } = downloadingService(downloadRecord({ receivedBytes: 1 * GB, bytesPerSecond: 10 * 1000 ** 2 }));
  const { root } = await startDownload(service);
  try {
    await settle(() => /1\.0 GB of 2\.0 GB/u.test(progressLine()), "sizes shown");
    assert.match(progressLine(), /Downloading… 50%/u);
    assert.match(progressLine(), /10 MB\/s/u);
    assert.match(progressLine(), /about 2 min left/u);
    state.current = downloadRecord({ receivedBytes: 2 * GB, phase: "verifying", bytesPerSecond: 0 });
    await settle(() => progressLine() === "Checking the download…", "verifying label");
  } finally {
    await act(async () => root.unmount());
  }
});

test("rank 14: no time left is shown without a rate", async () => {
  const { service } = downloadingService(downloadRecord({ receivedBytes: 1 * GB, bytesPerSecond: 0 }));
  const { root } = await startDownload(service);
  try {
    await settle(() => /1\.0 GB of 2\.0 GB/u.test(progressLine()), "sizes shown");
    assert.doesNotMatch(progressLine(), /left|\/s/u);
  } finally {
    await act(async () => root.unmount());
  }
});

test("rank 14: a failed record surfaces the engine's own error under a plain lead-in, capped", async () => {
  const long = `disk write failed: ${"x".repeat(9000)}`.slice(0, 8192);
  const { service } = downloadingService(downloadRecord({ phase: "failed", error: long }));
  const { root } = await startDownload(service);
  try {
    await settle(() => errorText().length > 0, "error shown");
    assert.match(errorText(), /^The download failed\. The Orvlet Engine said: disk write failed: x+…$/u);
    assert.ok(errorText().length < 700, "the engine error is capped");
    assert.ok(document.querySelector('[data-testid="first-model-get"]'), "Get it is offered again");
  } finally {
    await act(async () => root.unmount());
  }
});

test("rank 14: a paused record gets its own state with Resume, which calls the engine's resume control", async () => {
  const { service, calls, state } = downloadingService(downloadRecord({ phase: "paused", receivedBytes: 1 * GB }));
  const { root } = await startDownload(service);
  try {
    await settle(() => Boolean(document.querySelector('[data-testid="first-model-resume"]')), "Resume shown");
    assert.equal(document.querySelector('[data-testid="first-model-card"]')?.getAttribute("data-phase"), "paused");
    assert.match(progressLine(), /Paused at 50%/u);
    assert.ok(document.querySelector('[data-testid="first-model-cancel"]'), "Cancel stays available");
    state.current = downloadRecord({ phase: "downloading", receivedBytes: 1 * GB });
    await clickTestId("first-model-resume");
    await settle(() => document.querySelector('[data-testid="first-model-card"]')?.getAttribute("data-phase") === "downloading", "downloading again");
    assert.deepEqual(calls.controlOrvletEngineDownload, [["resume", "dl-1"]]);
    assert.equal(document.querySelector('[data-testid="first-model-resume"]'), null);
  } finally {
    await act(async () => root.unmount());
  }
});

test("rank 14: a record absent for several polls becomes failed with the removed-download message", async () => {
  const { service } = downloadingService(null);
  const { root } = await startDownload(service);
  try {
    await settle(() => document.querySelector('[data-testid="first-model-card"]')?.getAttribute("data-phase") === "failed", "failed");
    assert.match(errorText(), /no longer listed by the Orvlet Engine/u);
  } finally {
    await act(async () => root.unmount());
  }
});

test("rank 14: the offline refusal names the Work offline switch", async () => {
  const { service } = downloadingService(null, {
    startOrvletEngineDownload: async () => {
      throw Object.assign(new Error("Orvlet is working offline, so connections outside this Mac are blocked. Turn off Work offline to connect."), { code: "EOFFLINE" });
    },
  });
  const { root } = await startDownload(service);
  try {
    await settle(() => errorText().length > 0, "error shown");
    assert.match(errorText(), /Turn off Work offline in Settings → Privacy & network/u);
  } finally {
    await act(async () => root.unmount());
  }
});

test("rank 37: every catalog entry has a licence, a base-model publisher and a base model", () => {
  assert.ok(FIRST_MODEL_CATALOG.length > 0);
  for (const entry of FIRST_MODEL_CATALOG) {
    assert.ok(entry.license.trim(), `${entry.repositoryId} has a licence`);
    assert.ok(entry.publisher.trim(), `${entry.repositoryId} has a publisher`);
    assert.match(entry.baseModel, /^[^/\s]+\/[^/\s]+$/u, `${entry.repositoryId} names its base model`);
  }
});

test("rank 37: the licence line shows before any download, and Get it starts the alternative the user picked", async () => {
  const { service, calls, state } = downloadingService(null);
  const { root } = await mountStep(service, { pollIntervalMs: 5 });
  try {
    await settle(() => Boolean(document.querySelector('[data-testid="first-model-alternatives"]')), "alternatives list");
    const source = () => document.querySelector('[data-testid="first-model-source"]')?.textContent ?? "";
    assert.match(source(), /^Source: Qwen\/Qwen3-\S+ by Qwen, converted by mlx-community · Licence: Apache-2\.0 \(from the model card, read 2026-12-12\) · \d+\.\d GB download$/u);
    assert.equal(calls.startOrvletEngineDownload, undefined, "the line is shown before any download starts");

    const radios = [...document.querySelectorAll<HTMLInputElement>('[data-testid^="first-model-choice-"]')];
    assert.ok(radios.length >= 2, "the recommendation and at least one alternative");
    assert.equal(radios[0]!.checked, true, "the recommendation is selected by default");
    const smallest = radios[radios.length - 1]!;
    const repository = smallest.getAttribute("data-testid")!.replace("first-model-choice-", "");
    await act(async () => {
      smallest.dispatchEvent(new testDom.window.MouseEvent("click", { bubbles: true }));
    });
    assert.equal(smallest.checked, true);
    assert.match(source(), new RegExp(`Source: ${FIRST_MODEL_CATALOG.find((entry) => entry.repositoryId === repository)!.baseModel.replace(".", "\\.")} by`, "u"));

    state.current = downloadRecord({ repository, license: { id: "apache-2.0", name: "Apache License 2.0", category: "permissive", requiresAcceptance: false, summary: "" } });
    await clickTestId("first-model-get");
    await settle(() => (calls.startOrvletEngineDownload?.length ?? 0) === 1, "download started");
    assert.equal((calls.startOrvletEngineDownload![0]![0] as { repository: string }).repository, repository, "start received the chosen entry");
    await settle(() => /Licence: Apache License 2\.0 \(from the Orvlet Engine\)/u.test(source()), "engine licence replaces the fallback");
  } finally {
    await act(async () => root.unmount());
  }
});
