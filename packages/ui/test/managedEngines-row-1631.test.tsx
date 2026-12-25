// Row 1631 (specs/managed-engine-installs-row-1631.md): Settings → Local models → Managed engines
// and the llama.cpp Not running entry, rendered against a scripted IPlatformService.managedEngines
// (and memoryLeases for enrolment). The fake replays the statuses Main answers
// (tests/managed-engine-installs-row1631.test.ts pins Main's behaviour).
//
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/managedEngines-row-1631.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test, { after } from "node:test";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { IPlatformService } from "@orvlet/shared";
import {
  MANAGED_ENGINE_RECIPES,
  type ManagedEngineBuild,
  type ManagedEngineRevisionRequest,
  type ManagedEngineStatus,
  type ManagedEnginesStatus,
} from "@orvlet/shared/managed-engine-installs";
import type { MemoryLeaseEnrollRequest, MemoryLeaseStatus } from "@orvlet/shared/memory-lease-broker";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { ManagedEnginesGroup } from "../src/settings/local-models/ManagedEnginesGroup.js";
import { LocalModelsStartHints } from "../src/settings/local-models/LocalModelsStartHints.js";
import { RUNTIME_START_HINTS } from "../src/settings/local-models/localModelsShared.js";
import { useManagedEngines } from "../src/settings/local-models/useManagedEngines.js";

after(() => testDom.window.close());
testDom.window.HTMLElement.prototype.scrollIntoView = () => {};

const LLAMA = MANAGED_ENGINE_RECIPES[0]!;
const OLD = LLAMA.revisions[0]!;
const NEW = LLAMA.revisions.at(-1)!;

function build(revision: { commit: string; tag: string }): ManagedEngineBuild {
  const installPath = `/Users/me/.orvlet/engines/llama.cpp/${revision.commit}`;
  return {
    revision: revision.commit,
    tag: revision.tag,
    recipeVersion: 1,
    installPath,
    executablePath: `${installPath}/bin/llama-server`,
    executableSha256: revision.commit.slice(0, 32).padEnd(64, "0"),
    sourceUrl: LLAMA.sourceUrl,
    builtAt: "2026-10-20T10:00:00.000Z",
    buildDevices: ["MTL0: Apple M5 Max (122000 MiB, 121999 MiB free)"],
  };
}

function engineStatus(overrides: Partial<ManagedEngineStatus> = {}): ManagedEngineStatus {
  return {
    engine: "llama.cpp",
    name: "llama.cpp",
    description: LLAMA.description,
    sourceUrl: LLAMA.sourceUrl,
    revisions: LLAMA.revisions,
    needsModel: true,
    server: { state: "stopped", baseUrl: "http://127.0.0.1:8080" },
    providerTemplateId: "llama-cpp",
    ...overrides,
  };
}

function fakePlatform(initial: ManagedEngineStatus, removalError?: string) {
  let status: ManagedEnginesStatus = { engines: [initial] };
  const listeners = new Set<(status: ManagedEnginesStatus) => void>();
  const calls: string[] = [];
  const installs: ManagedEngineRevisionRequest[] = [];
  const enrolls: MemoryLeaseEnrollRequest[] = [];
  const set = (engine: ManagedEngineStatus) => {
    status = { engines: [engine] };
    for (const listener of listeners) listener(structuredClone(status));
    return structuredClone(status);
  };
  const llama = () => status.engines[0]!;
  const managedEngines: NonNullable<IPlatformService["managedEngines"]> = {
    getStatus: async () => {
      calls.push("getStatus");
      return structuredClone(status);
    },
    resolveLatest: async () => ({...structuredClone(status),updates:{revision:1,checking:false,rows:[{id:"llama.cpp",name:"llama.cpp",state:"checked",management:llama().current?"managed":"not-installed",message:"fixture official release",resolvedRevision:NEW,externalPaths:[]}]}}),
    preview: async (request) => {
      calls.push(`preview:${request.revision}`);
      const revision = LLAMA.revisions.find((entry) => entry.commit === request.revision)!;
      return {
        engine: "llama.cpp",
        name: "llama.cpp",
        revision,
        sourceUrl: LLAMA.sourceUrl,
        installPath: `/Users/me/.orvlet/engines/llama.cpp/${revision.commit}`,
        kind: llama().current ? "update" : "install",
        steps: [{ label: `Fetch commit ${revision.commit} (${revision.tag})`, argv: ["/usr/bin/git", "fetch", LLAMA.sourceUrl, revision.commit], network: true }],
        tools: [{ name: "cmake", path: "/opt/homebrew/bin/cmake" }],
        diskEstimateBytes: 1024 ** 3,
        freeBytes: 50 * 1024 ** 3,
        untouchedInstalls: ["/opt/homebrew/bin/llama-server"],
        blockers: [],
        notes: ["Your own llama.cpp installs listed here are not changed, started or stopped."],
      };
    },
    install: async (request) => {
      installs.push(request);
      const revision = LLAMA.revisions.find((entry) => entry.commit === request.revision)!;
      const previous = llama().current;
      const { updateAvailable: _drop, ...rest } = llama();
      const next: ManagedEngineStatus = { ...rest, current: build(revision), ...(previous ? { previous } : {}) };
      return set(revision.commit === OLD.commit ? { ...next, updateAvailable: NEW } : next);
    },
    remove: async (request) => {
      calls.push(`remove:${request.engine}`);
      if (removalError) throw new Error(removalError);
      return set(engineStatus({ modelPath: llama().modelPath }));
    },
    cancel: async () => structuredClone(status),
    rollback: async () => {
      calls.push("rollback");
      const { current, previous } = llama();
      return set({ ...llama(), current: previous!, previous: current!, updateAvailable: NEW });
    },
    chooseModel: async () => {
      calls.push("chooseModel");
      return set({ ...llama(), modelPath: "/Users/me/models/qwen3-0.6b.gguf", startCommand: [llama().current!.executablePath, "-m", "/Users/me/models/qwen3-0.6b.gguf", "--jinja", "--host", "127.0.0.1", "--port", "8080"] });
    },
    start: async () => {
      calls.push("start");
      return set({ ...llama(), server: { state: "running", baseUrl: "http://127.0.0.1:8080", pid: 4242, revision: llama().current!.revision } });
    },
    openLog: async (request: { engine: string }) => {
      calls.push(`openLog:${request.engine}`);
    },
    openWebUi: async (request: { engine: string }) => {
      calls.push(`openWebUi:${request.engine}`);
      return { url: "http://127.0.0.1:8080/" };
    },
    stop: async () => {
      calls.push("stop");
      return set({ ...llama(), server: { state: "stopped", baseUrl: "http://127.0.0.1:8080" } });
    },
    onStatusChanged: (callback) => {
      listeners.add(callback);
      return () => listeners.delete(callback);
    },
  };
  let leaseStatus = { engines: [] } as unknown as MemoryLeaseStatus;
  const memoryLeases = {
    getStatus: async () => leaseStatus,
    enroll: async (request: MemoryLeaseEnrollRequest) => {
      enrolls.push(request);
      leaseStatus = { engines: [{ id: "ext-000000000001", label: request.label, runtime: request.runtime, baseUrl: "http://127.0.0.1:8080", unloadMethod: request.unloadMethod ?? "none", hasStartCommand: true, startedByOrvlet: false, rank: 1, boundary: "idle-signal" }] } as unknown as MemoryLeaseStatus;
      return leaseStatus;
    },
    onStatusChanged: () => () => undefined,
  };
  return {
    platform: { managedEngines, memoryLeases } as unknown as IPlatformService,
    calls,
    set,
    installs,
    enrolls,
  };
}

async function flush(run?: () => void) {
  await act(async () => {
    run?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function mount(element: React.ReactElement) {
  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.append(container);
  const root: Root = createRoot(container);
  await act(async () => root.render(element));
  await flush();
  return {
    container,
    async unmount() {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

function byTestId<T extends HTMLElement = HTMLElement>(testId: string): T {
  const element = testDom.window.document.querySelector<T>(`[data-testid="${testId}"]`);
  assert.ok(element, `missing ${testId}`);
  return element;
}
const maybe = (testId: string) => testDom.window.document.querySelector(`[data-testid="${testId}"]`);

function Page({ onError = () => undefined }: { onError?: (message: string) => void }) {
  const controller = useManagedEngines();
  return (
    <>
      <LocalModelsStartHints hints={RUNTIME_START_HINTS.filter((hint) => hint.name === "llama.cpp")} apps={[]} onError={onError} managedEngines={controller} />
      <ManagedEnginesGroup controller={controller} />
    </>
  );
}

test("Install shows the pinned commit, the source URL, every command and the untouched user install before anything runs", async () => {
  const fake = fakePlatform(engineStatus());
  const view = await mount(<PlatformProvider platform={fake.platform}><Page /></PlatformProvider>);
  try {
    assert.match(byTestId(`managed-engine-state-llama.cpp`).textContent ?? "", /Not installed/u);
    assert.equal(maybe("managed-llama-cpp-start"), null, "no Start without an install");
    await flush(() => byTestId(`managed-engine-install-llama.cpp`).click());
    await flush();
    assert.deepEqual(fake.installs, [], "opening the preview installs nothing");
    assert.equal(byTestId("managed-engine-preview-commit").textContent, `${NEW.tag} · ${NEW.commit}`);
    assert.equal(byTestId("managed-engine-preview-source").textContent, LLAMA.sourceUrl);
    assert.match(byTestId("managed-engine-preview-steps").textContent ?? "", new RegExp(`fetch ${LLAMA.sourceUrl.replace(/\./gu, "\\.")} ${NEW.commit}`, "u"));
    assert.match(byTestId("managed-engine-preview-steps").textContent ?? "", /\(network\)/u);
    assert.match(byTestId("managed-engine-preview-untouched").textContent ?? "", /\/opt\/homebrew\/bin\/llama-server/u);
    await flush(() => byTestId<HTMLButtonElement>("managed-engine-preview-confirm").click());
    await flush();
    assert.deepEqual(fake.installs, [{ engine: "llama.cpp", revision: NEW.commit }]);
    assert.equal(maybe("managed-engine-preview"), null, "the preview closes after the install");
    assert.match(byTestId(`managed-engine-state-llama.cpp`).textContent ?? "", /Installed, stopped/u);
  } finally {
    await view.unmount();
  }
});

test("update keeps the previous build, roll back swaps, and Start appears under Not running once a model is chosen", async () => {
  const fake = fakePlatform(engineStatus({ current: build(OLD), updateAvailable: NEW }));
  const errors: string[] = [];
  const view = await mount(<PlatformProvider platform={fake.platform}><Page onError={(message) => errors.push(message)} /></PlatformProvider>);
  try {
    assert.match(byTestId("managed-llama-cpp-start").textContent ?? "", /installed and stopped/u);
    assert.equal(byTestId<HTMLButtonElement>("managed-llama-cpp-start-button").disabled, true, "Start waits for a model");
    await flush(() => byTestId(`managed-engine-update-llama.cpp`).click());
    await flush();
    await flush(() => byTestId<HTMLButtonElement>("managed-engine-preview-confirm").click());
    await flush();
    assert.deepEqual(fake.installs, [{ engine: "llama.cpp", revision: NEW.commit }]);
    assert.match(byTestId(`managed-engine-state-llama.cpp`).textContent ?? "", new RegExp(`previous build ${OLD.tag}`, "u"));
    assert.equal(maybe(`managed-engine-update-llama.cpp`), null);

    await flush(() => byTestId(`managed-engine-rollback-llama.cpp`).click());
    await flush();
    assert.ok(fake.calls.includes("rollback"));
    assert.match(byTestId(`managed-engine-state-llama.cpp`).textContent ?? "", new RegExp(`previous build ${NEW.tag}`, "u"));
    assert.ok(maybe(`managed-engine-update-llama.cpp`), "the newer build is offered again");

    await flush(() => byTestId(`managed-engine-model-llama.cpp`).click());
    await flush();
    assert.equal(byTestId<HTMLButtonElement>("managed-llama-cpp-start-button").disabled, false);
    await flush(() => byTestId("managed-llama-cpp-start-button").click());
    await flush();
    assert.ok(fake.calls.includes("start"));
    assert.equal(maybe("managed-llama-cpp-start"), null, "a running engine is no longer under Not running");
    assert.match(byTestId(`managed-engine-state-llama.cpp`).textContent ?? "", /Running · http:\/\/127\.0\.0\.1:8080/u);
    await flush(() => byTestId(`managed-engine-web-ui-llama.cpp`).click());
    await flush();
    assert.ok(fake.calls.includes("openWebUi:llama.cpp"), "Open web UI names only the engine");
    await flush(() => byTestId(`managed-engine-stop-llama.cpp`).click());
    await flush();
    assert.ok(fake.calls.includes("stop"));
    assert.equal(maybe(`managed-engine-web-ui-llama.cpp`), null, "Open web UI is offered only while running");
    assert.deepEqual(errors, []);
  } finally {
    await view.unmount();
  }
});

test("Enroll for memory leases passes the managed start command and unload method none", async () => {
  const fake = fakePlatform(engineStatus({ current: build(NEW) }));
  const view = await mount(<PlatformProvider platform={fake.platform}><Page /></PlatformProvider>);
  try {
    assert.equal(maybe(`managed-engine-enroll-llama.cpp`), null, "no enrolment before a start command exists (no model)");
    await flush(() => byTestId(`managed-engine-model-llama.cpp`).click());
    await flush();
    await flush(() => byTestId(`managed-engine-enroll-llama.cpp`).click());
    await flush();
    assert.equal(fake.enrolls.length, 1);
    const request = fake.enrolls[0]!;
    assert.equal(request.runtime, "llama.cpp");
    assert.equal(request.unloadMethod, "none");
    assert.equal(request.baseUrl, "http://127.0.0.1:8080");
    assert.equal(request.startCommand?.[0], `/Users/me/.orvlet/engines/llama.cpp/${NEW.commit}/bin/llama-server`);
    assert.ok(maybe(`managed-engine-enrolled-llama.cpp`));
    assert.equal(maybe(`managed-engine-enroll-llama.cpp`), null);
    await flush(() => byTestId("managed-engine-remove-llama.cpp").click());
    await flush(() => byTestId("managed-engine-remove-confirm").click());
    await flush();
    assert.match(byTestId("managed-engine-enrolled-llama.cpp").textContent!, /enrollment is retained.*Update its saved start command/u);
  } finally {
    await view.unmount();
  }
});

test("platforms without managedEngines show nothing", async () => {
  const view = await mount(<PlatformProvider platform={{} as IPlatformService}><Page /></PlatformProvider>);
  try {
    assert.equal(maybe("managed-engines"), null);
    assert.equal(maybe("managed-llama-cpp-start"), null);
  } finally {
    await view.unmount();
  }
});

test("an install shows every planned step with its progress, and a failure shows the last 20 lines, Copy log and Show full log", async () => {
  const steps = ["Create an empty repository", "Fetch commit", "Check out the fetched commit", "Verify the checked-out commit equals the pin", "Configure the Metal build", "Build llama-server (downloads its prebuilt web UI)", "Check the build runs", "Check the build lists a Metal device"];
  const running = engineStatus({
    operation: { kind: "install", revision: NEW.commit, tag: NEW.tag, step: steps[5]!, stepIndex: 5, stepCount: 8, steps, startedAt: new Date(0).toISOString() },
  });
  const fake = fakePlatform(running);
  const view = await mount(<PlatformProvider platform={fake.platform}><Page /></PlatformProvider>);
  try {
    const list = byTestId("managed-engine-steps-llama.cpp");
    const items = [...list.querySelectorAll("li")];
    assert.equal(items.length, 8, "all eight steps are listed, configure, build and both checks included");
    assert.deepEqual(items.map((item) => item.getAttribute("data-step-state")), ["done", "done", "done", "done", "done", "running", "waiting", "waiting"]);
    assert.match(items[4]!.textContent ?? "", /5\. Configure the Metal build/u);
    assert.match(items[7]!.textContent ?? "", /8\. Check the build lists a Metal device/u);
  } finally {
    await view.unmount();
  }
  const lines = Array.from({ length: 30 }, (_, index) => `line ${index + 1}`);
  const failed = fakePlatform(engineStatus({ message: "Build llama-server failed (exit code 2).", logTail: lines, hasLog: true }));
  const failedView = await mount(<PlatformProvider platform={failed.platform}><Page /></PlatformProvider>);
  try {
    const tail = byTestId("managed-engine-log-tail-llama.cpp").textContent ?? "";
    assert.equal(tail.split("\n").length, 20, "the last 20 lines are shown open");
    assert.ok(tail.startsWith("line 11") && tail.endsWith("line 30"));
    assert.ok(maybe("managed-engine-copy-log-llama.cpp"), "Copy log is offered");
    await flush(() => byTestId("managed-engine-full-log-llama.cpp").click());
    await flush();
    assert.ok(failed.calls.includes("openLog:llama.cpp"), "Show full log asks Main to open the log by engine id");
  } finally {
    await failedView.unmount();
  }
});


test("Remove requires confirmation, names both builds and retained data, and updates from the hook answer", async () => {
  const fake = fakePlatform(engineStatus({ current: build(NEW), previous: build(OLD), modelPath: "/models/keep.gguf" }));
  const view = await mount(<PlatformProvider platform={fake.platform}><Page /></PlatformProvider>);
  try {
    await flush(() => byTestId("managed-engine-remove-llama.cpp").click());
    assert.equal(fake.calls.some((call) => call.startsWith("remove:")), false);
    const dialog = testDom.window.document.querySelector('[role="dialog"]')!;
    assert.match(dialog.textContent!, /Model files, model selection, logs and externally installed engines are kept/u);
    assert.ok(dialog.textContent!.includes(OLD.commit) && dialog.textContent!.includes(NEW.commit));
    await flush(() => byTestId("managed-engine-remove-dismiss").click());
    assert.equal(fake.calls.some((call) => call.startsWith("remove:")), false);
    await flush(() => byTestId("managed-engine-remove-llama.cpp").click());
    await flush(() => byTestId("managed-engine-remove-confirm").click());
    await flush();
    assert.ok(fake.calls.includes("remove:llama.cpp"));
    assert.match(byTestId("managed-engine-state-llama.cpp").textContent!, /Not installed/u);
    assert.equal(maybe("managed-engine-remove-llama.cpp"), null);
    assert.equal(maybe("managed-llama-cpp-start"), null);
  } finally { await view.unmount(); }
});

test("Remove failure remains visible and retryable; incomplete removal hides both Start surfaces", async () => {
  const fake = fakePlatform(engineStatus({ current: build(NEW), removalPending: true, modelPath: "/models/keep.gguf" }), "Removal refused: the managed executable has changed.");
  const view = await mount(<PlatformProvider platform={fake.platform}><Page /></PlatformProvider>);
  try {
    assert.equal(maybe("managed-engine-start-llama.cpp"), null);
    assert.equal(maybe("managed-llama-cpp-start"), null);
    assert.match(byTestId("managed-engine-state-llama.cpp").textContent!, /Removal incomplete/u);
    assert.match(byTestId("managed-engine-remove-llama.cpp").textContent!, /Retry removal/u);
    await flush(() => byTestId("managed-engine-remove-llama.cpp").click());
    await flush(() => byTestId("managed-engine-remove-confirm").click());
    await flush();
    assert.match(testDom.window.document.querySelector('[role="dialog"]')!.textContent!, /managed executable has changed/u);
    assert.equal(byTestId<HTMLButtonElement>("managed-engine-remove-confirm").disabled, false);
  } finally { await view.unmount(); }
});

test("operation broadcasts disable removal confirmation and removal exposes no ineffective Cancel", async () => {
  const fake = fakePlatform(engineStatus({ current: build(NEW) }));
  const view = await mount(<PlatformProvider platform={fake.platform}><Page /></PlatformProvider>);
  try {
    await flush(() => byTestId("managed-engine-remove-llama.cpp").click());
    await flush(() => { fake.set(engineStatus({ current: build(NEW), operation: { kind: "remove", revision: "", tag: "", step: "Removing managed builds", stepIndex: 0, stepCount: 1, startedAt: new Date(0).toISOString() } })); });
    assert.equal(byTestId<HTMLButtonElement>("managed-engine-remove-confirm").disabled, true);
    assert.equal(maybe("managed-engine-cancel-llama.cpp"), null);
    assert.match(byTestId("managed-engine-operation-llama.cpp").textContent!, /Removing managed builds/u);
  } finally { await view.unmount(); }
});


test("broker admission reports its owner and disables manager Start and Remove before port bind", async () => {
  const fake = fakePlatform(engineStatus({ current: build(NEW), modelPath: "/models/keep.gguf", enrolledLaunchActive: true }));
  const view = await mount(<PlatformProvider platform={fake.platform}><Page /></PlatformProvider>);
  try {
    assert.match(byTestId("managed-engine-state-llama.cpp").textContent!, /Memory-lease launch starting or running/u);
    assert.equal(byTestId<HTMLButtonElement>("managed-engine-remove-llama.cpp").disabled, true);
    assert.equal(byTestId<HTMLButtonElement>("managed-engine-start-llama.cpp").disabled, true);
    assert.equal(maybe("managed-engine-stop-llama.cpp"), null, "manager does not claim broker signal ownership");
    assert.equal(maybe("managed-llama-cpp-start"), null);
  } finally { await view.unmount(); }
});

test("Ollama compatibility and engine license stay explicit; unsupported Start and missing web UI are truthful", async () => {
  const ollama = MANAGED_ENGINE_RECIPES.find((entry) => entry.engine === "ollama")!;
  const fake = fakePlatform(engineStatus({
    engine: "ollama", name: "Ollama", description: ollama.description, revisions: ollama.revisions,
    needsModel: false, current: build(NEW), license: ollama.license,
    compatibility: { state: "unsupported", reason: "No reviewed Ollama installation recipe for linux-x64." },
  }));
  const view = await mount(<PlatformProvider platform={fake.platform}><Page /></PlatformProvider>);
  try {
    assert.match(byTestId("managed-engine-license-ollama").textContent!, /MIT.*separate terms/u);
    assert.match(byTestId("managed-engine-compatibility-ollama").textContent!, /Unsupported.*linux-x64/u);
    assert.equal(byTestId<HTMLButtonElement>("managed-engine-start-ollama").disabled, true);
    assert.equal(maybe("managed-engine-enroll-ollama"), null);
    await flush(() => fake.set(engineStatus({ engine: "ollama", name: "Ollama", revisions: ollama.revisions, needsModel: false, server: { state: "running", baseUrl: "http://127.0.0.1:11435" } })));
    assert.equal(maybe("managed-engine-web-ui-ollama"), null);
  } finally { await view.unmount(); }
});

test("oMLX names headless capability, Apache license, unsupported host and retained data", async () => {
  const recipe = MANAGED_ENGINE_RECIPES.find((entry) => entry.engine === "omlx")!;
  const fake = fakePlatform(engineStatus({ engine: "omlx", name: recipe.name, description: recipe.description,
    revisions: recipe.revisions, needsModel: false, current: build(NEW), license: recipe.license,
    compatibility: { state: "unsupported", reason: "oMLX requires macOS 15.0 or later." } }));
  const view = await mount(<PlatformProvider platform={fake.platform}><Page /></PlatformProvider>);
  try {
    assert.match(byTestId("managed-engine-license-omlx").textContent!, /Apache-2.0/u);
    assert.match(byTestId("managed-engine-compatibility-omlx").textContent!, /Unsupported.*macOS 15/u);
    assert.equal(byTestId<HTMLButtonElement>("managed-engine-start-omlx").disabled, true);
    assert.equal(maybe("managed-engine-enroll-omlx"), null);
    await flush(() => byTestId("managed-engine-remove-omlx").click());
    assert.match(testDom.window.document.querySelector('[role="dialog"]')!.textContent!, /oMLX models, settings, home, caches and notices.*retained/u);
  } finally { await view.unmount(); }
});

test("channel preview retains its resolved release without a historical revision selector", async () => {
  const fake = fakePlatform(engineStatus({ current: build(OLD), updateAvailable: NEW }));
  const mounted = await mount(<PlatformProvider platform={fake.platform}><Page /></PlatformProvider>);
  try {
    await flush(() => byTestId<HTMLButtonElement>("managed-engine-update-llama.cpp").click());
    assert.ok(byTestId("managed-engine-preview-commit").textContent?.includes(NEW.commit));
    assert.equal(Boolean(document.querySelector('select[aria-label="Engine release"]')), false);
    assert.doesNotMatch(document.querySelector('[role="dialog"]')!.textContent!, /Install the latest stable engine release/u);
    assert.ok(byTestId("managed-engine-preview-commit").textContent?.includes(NEW.commit));
    assert.equal(byTestId<HTMLButtonElement>("managed-engine-preview-confirm").disabled, false);
    assert.equal(fake.calls.filter((entry) => entry.startsWith("preview:")).length, 1);
  } finally { await mounted.unmount(); }
});

test("running managed Rapid-MLX does not advertise an unreviewed web UI", async () => {
  const recipe = MANAGED_ENGINE_RECIPES.find((entry) => entry.engine === "rapid-mlx")!;
  const fake = fakePlatform(engineStatus({ engine: "rapid-mlx", name: "Rapid-MLX", revisions: recipe.revisions,
    current: build(NEW), server: { state: "running", baseUrl: "http://127.0.0.1:8023", pid: 4242 } }));
  const view = await mount(<PlatformProvider platform={fake.platform}><Page /></PlatformProvider>);
  try { assert.equal(Boolean(maybe("managed-engine-web-ui-rapid-mlx")), false); }
  finally { await view.unmount(); }
});
