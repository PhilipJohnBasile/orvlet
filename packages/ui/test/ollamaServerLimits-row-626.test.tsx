// Row 626 (specs/ollama-server-limits-row-626.md): Settings → Local models Start with limits,
// the runtime card of the server Orvlet started, and Read from server for its providers, rendered
// against a scripted IPlatformService.ollamaServer.
//
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/ollamaServerLimits-row-626.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test, { after } from "node:test";
import React, { act, useCallback, useEffect, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { IServiceAccessor, LocalRuntimeStatus } from "@orvlet/services";
import type { IPlatformService } from "@orvlet/shared";
import type { OllamaManagedServerStatus, OllamaServerStartRequest } from "@orvlet/shared/ollama-managed-server";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { getProviderFormLabel, type ProviderSettingsFormProvider } from "../src/lib/providerSettingsFormTypes.js";
import { registerBaseWorkspaceServices, useRemoteWorkspaceSessionStore } from "../src/store/remoteWorkspaceSessionStore.js";
import { LocalModelsStartHints } from "../src/settings/local-models/LocalModelsStartHints.js";
import { LocalRuntimeCard } from "../src/settings/local-models/LocalRuntimeCard.js";
import { RUNTIME_START_HINTS, sameServer } from "../src/settings/local-models/localModelsShared.js";
import { OllamaServerLimitsDialogHost } from "../src/settings/local-models/OllamaManagedServerControls.js";
import { useOllamaManagedServer, useOllamaServerSettledChange } from "../src/settings/local-models/useOllamaManagedServer.js";
import { ParallelRequestsField } from "../src/settings/model-provider-section/ProviderParallelRequestsField.js";
import { LocalModelsSection } from "../src/settings/LocalModelsSection.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";

after(() => testDom.window.close());
testDom.window.HTMLElement.prototype.scrollIntoView = () => {};

const BASE_URL = "http://127.0.0.1:11434";
/** No test reads Main's status this often; past it the fake stops answering (see getStatus). */
const RUNAWAY_STATUS_READS = 40;

interface LaunchFailure {
  readonly message: string;
  readonly logTail: readonly string[];
}

/**
 * IPlatformService.ollamaServer replaying the status sequences Main broadcasts
 * (tests/ollama-managed-server-row626.test.ts pins them): Start is starting → running or failed,
 * Change limits is stopping → starting → running or failed, Stop is stopping → stopped. `answering`
 * is what a page scan finds on Ollama's port. Like Electron's IPC, every answer and broadcast is a
 * fresh copy (structured clone), never the object Main holds.
 */
function ollamaPlatform(initial: OllamaManagedServerStatus, options: { answering?: boolean; stopBetweenRestart?: boolean } = {}) {
  let status = initial;
  let answering = options.answering ?? false;
  const listeners = new Set<(status: OllamaManagedServerStatus) => void>();
  const starts: OllamaServerStartRequest[] = [];
  const statusReads: unknown[] = [];
  let stops = 0;
  let startError: Error | null = null;
  let launchFailure: LaunchFailure | null = null;
  const emit = (next: OllamaManagedServerStatus) => {
    status = next;
    for (const listener of listeners) listener(structuredClone(next));
  };
  const base = () => ({
    baseUrl: status.baseUrl,
    inherited: status.inherited,
    ...(status.executablePath ? { executablePath: status.executablePath } : {}),
  });
  const ollamaServer: NonNullable<IPlatformService["ollamaServer"]> = {
    getStatus: async (request) => {
      statusReads.push(request);
      // A page that reads in a loop would hang the test; stop answering so its assertions report it.
      if (statusReads.length > RUNAWAY_STATUS_READS) return new Promise<OllamaManagedServerStatus>(() => {});
      return structuredClone(status);
    },
    start: async (request) => {
      starts.push(request);
      // Refused before anything ran (validation, port taken): Main changes no state.
      if (startError) throw startError;
      if (request.replaceRunning && (status.state === "running" || status.state === "starting")) {
        emit({ ...base(), state: "stopping", ...(status.limits ? { limits: status.limits } : {}) });
        answering = false;
        // What Main broadcast before the rework; the page must cope with either sequence.
        if (options.stopBetweenRestart) emit({ ...base(), state: "stopped", ...(status.limits ? { limits: status.limits } : {}) });
      }
      emit({ ...base(), state: "starting", limits: request.limits });
      if (launchFailure) {
        const failure = launchFailure;
        launchFailure = null;
        emit({ ...base(), state: "failed", limits: request.limits, message: failure.message, logTail: failure.logTail });
        throw new Error(`Error invoking remote method 'orvlet:ollama-server-start': Error: ${failure.message}`);
      }
      answering = true;
      emit({ ...base(), state: "running", limits: request.limits, reported: { numParallel: request.limits.numParallel ?? 1 } });
      return structuredClone(status);
    },
    stop: async () => {
      stops += 1;
      emit({ ...base(), state: "stopping", ...(status.limits ? { limits: status.limits } : {}) });
      answering = false;
      emit({ ...base(), state: "stopped", ...(status.limits ? { limits: status.limits } : {}) });
      return structuredClone(status);
    },
    onStatusChanged: (callback) => {
      listeners.add(callback);
      return () => listeners.delete(callback);
    },
  };
  return {
    platform: { ollamaServer } as unknown as IPlatformService,
    starts,
    statusReads,
    scans: 0,
    get stops() {
      return stops;
    },
    get answering() {
      return answering;
    },
    set answering(value: boolean) {
      answering = value;
    },
    failStartsWith(error: Error) {
      startError = error;
    },
    failNextLaunch(failure: LaunchFailure) {
      launchFailure = failure;
    },
    /** Main's broadcast for an exit Orvlet did not ask for. */
    exitUnexpectedly(failure: LaunchFailure) {
      answering = false;
      emit({ ...base(), state: "failed", ...(status.limits ? { limits: status.limits } : {}), message: failure.message, logTail: failure.logTail });
    },
    emit,
  };
}
type FakeOllama = ReturnType<typeof ollamaPlatform>;

function runningStatus(overrides: Partial<OllamaManagedServerStatus> = {}): OllamaManagedServerStatus {
  return {
    state: "running",
    baseUrl: BASE_URL,
    executablePath: "/opt/homebrew/bin/ollama",
    inherited: {},
    limits: { numParallel: 4, maxQueue: 16 },
    reported: { numParallel: 4, maxLoadedModels: 0, maxQueue: 32 },
    version: "0.35.0",
    ...overrides,
  };
}

async function mount(element: React.ReactElement, services: Partial<IServiceAccessor> = {}) {
  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.append(container);
  const root: Root = createRoot(container);
  const render = (next: React.ReactElement) =>
    act(async () => root.render(<ServiceProvider services={services as IServiceAccessor}>{next}</ServiceProvider>));
  await render(element);
  await flush();
  return {
    container,
    render,
    async unmount() {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

async function flush(run?: () => void) {
  await act(async () => {
    run?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function byTestId<T extends HTMLElement = HTMLElement>(testId: string): T {
  const element = testDom.window.document.querySelector<T>(`[data-testid="${testId}"]`);
  assert.ok(element, `missing ${testId}`);
  return element;
}

async function type(testId: string, value: string) {
  const input = byTestId<HTMLInputElement>(testId);
  await flush(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
  });
}

function Hints() {
  const controller = useOllamaManagedServer();
  return (
    <>
      <LocalModelsStartHints
        hints={RUNTIME_START_HINTS.filter((hint) => hint.templateId === "ollama")}
        apps={[]}
        onError={() => {}}
        ollamaServer={controller}
      />
      {controller ? <OllamaServerLimitsDialogHost controller={controller} /> : null}
    </>
  );
}

const OLLAMA_RUNTIME = {
  runtime: "ollama",
  templateId: "ollama",
  name: "Ollama",
  baseUrl: BASE_URL,
  apiType: "openai-chat-completions",
  models: [],
  notes: [],
  manageable: false,
} as unknown as LocalRuntimeStatus;

/**
 * Settings → Local models as LocalModelsSection wires it: one controller, a scan of Ollama's port
 * (`fake.answering`), the runtime card or the Not running entry, the page's limits dialog, and a
 * rescan whenever Main's server settles in another state.
 */
function Page({ fake, providers = [] }: { fake: FakeOllama; providers?: readonly ProviderSettingsFormProvider[] }) {
  const controller = useOllamaManagedServer();
  const [runtimes, setRuntimes] = useState<readonly LocalRuntimeStatus[]>([]);
  const rescan = useCallback(() => {
    fake.scans += 1;
    setRuntimes(fake.answering ? [OLLAMA_RUNTIME] : []);
  }, [fake]);
  useEffect(() => rescan(), [rescan]);
  useOllamaServerSettledChange(controller, rescan);
  const missing = RUNTIME_START_HINTS.filter(
    (hint) => hint.templateId === "ollama" && !runtimes.some((runtime) => sameServer(runtime.baseUrl, hint.baseUrl)),
  );
  return (
    <>
      {runtimes.map((runtime) => (
        <LocalRuntimeCard
          key={runtime.baseUrl}
          runtime={runtime}
          providers={providers.filter((entry) => sameServer(entry.config.api?.baseUrl, runtime.baseUrl))}
          pulls={[]}
          creating={false}
          onAddAsProvider={() => {}}
          onChanged={rescan}
          onError={() => {}}
          ollamaServer={controller}
        />
      ))}
      <LocalModelsStartHints hints={missing} apps={[]} onError={() => {}} ollamaServer={controller} />
      {controller ? <OllamaServerLimitsDialogHost controller={controller} /> : null}
    </>
  );
}

function query(selector: string): Element | null {
  return testDom.window.document.querySelector(selector);
}

function pageText(): string {
  return testDom.window.document.body.textContent ?? "";
}

test("Not running → Ollama offers Start with limits and sends only validated limits", async () => {
  const fake = ollamaPlatform({ state: "stopped", baseUrl: BASE_URL, executablePath: "/opt/homebrew/bin/ollama", inherited: { numParallel: 7 } });
  const view = await mount(<PlatformProvider platform={fake.platform}><Page fake={fake} /></PlatformProvider>);
  try {
    const scansBefore = fake.scans;
    await flush(() => byTestId("ollama-server-start-open").click());
    const dialog = byTestId("ollama-server-limits-dialog");
    assert.match(dialog.textContent ?? "", /\/opt\/homebrew\/bin\/ollama serve/u);
    assert.match(dialog.textContent ?? "", /OLLAMA_NUM_PARALLEL[\s\S]*OLLAMA_MAX_LOADED_MODELS[\s\S]*OLLAMA_MAX_QUEUE/u);
    assert.equal(byTestId<HTMLInputElement>("ollama-server-limit-numParallel").value, "7", "pre-filled from the environment");
    assert.match(dialog.textContent ?? "", /Filled in from these variables in your environment/u);

    await type("ollama-server-limit-numParallel", "0");
    await flush(() => byTestId<HTMLButtonElement>("ollama-server-limits-submit").click());
    assert.match(dialog.textContent ?? "", /Parallel requests per model must be a whole number from 1 to 64, or empty\./u);
    assert.equal(fake.starts.length, 0, "an invalid value never reaches Main");

    await type("ollama-server-limit-numParallel", "4");
    await type("ollama-server-limit-maxLoadedModels", "2");
    await type("ollama-server-limit-maxQueue", "16");
    await flush(() => byTestId<HTMLButtonElement>("ollama-server-limits-submit").click());
    await flush();
    assert.deepEqual(fake.starts, [{ limits: { numParallel: 4, maxLoadedModels: 2, maxQueue: 16 } }]);
    assert.equal(fake.scans, scansBefore + 1, "the page looks again once the server runs");
    assert.equal(query('[data-testid="ollama-server-limits-dialog"]'), null);
    assert.match(byTestId("ollama-server-summary").textContent ?? "", /Started by Orvlet/u, "the started server's card appears");
    assert.equal(query('[data-testid="ollama-server-start"]'), null, "the Not running entry is gone");
  } finally {
    await view.unmount();
  }
});

test("a refused start keeps the dialog open with Main's plain message", async () => {
  const fake = ollamaPlatform({ state: "stopped", baseUrl: BASE_URL, executablePath: "/usr/local/bin/ollama", inherited: {} });
  fake.failStartsWith(
    new Error(
      "Error invoking remote method 'orvlet:ollama-server-start': Error: An Ollama server (version 0.35.0) is already running at http://127.0.0.1:11434. Quit it first.",
    ),
  );
  const view = await mount(<PlatformProvider platform={fake.platform}><Page fake={fake} /></PlatformProvider>);
  try {
    const scansBefore = fake.scans;
    await flush(() => byTestId("ollama-server-start-open").click());
    assert.equal(byTestId<HTMLInputElement>("ollama-server-limit-numParallel").value, "", "nothing invented without a source");
    await flush(() => byTestId<HTMLButtonElement>("ollama-server-limits-submit").click());
    await flush();
    const alert = byTestId("ollama-server-limits-dialog").querySelector('[role="alert"]');
    assert.equal(alert?.textContent, "An Ollama server (version 0.35.0) is already running at http://127.0.0.1:11434. Quit it first.");
    assert.equal(fake.scans, scansBefore, "nothing changed in Main, so the page does not look again");
  } finally {
    await view.unmount();
  }
});

test("without an ollama command, or on platforms without the bridge, nothing new is offered", async () => {
  const fake = ollamaPlatform({ state: "stopped", baseUrl: BASE_URL, inherited: {} });
  const view = await mount(<PlatformProvider platform={fake.platform}><Hints /></PlatformProvider>);
  try {
    assert.equal(query('[data-testid="ollama-server-start"]'), null);
    await view.render(<PlatformProvider platform={{} as IPlatformService}><Hints /></PlatformProvider>);
    assert.equal(query('[data-testid="ollama-server-start"]'), null);
    assert.match(view.container.textContent ?? "", /ollama serve/u, "the Terminal hint stays");
  } finally {
    await view.unmount();
  }
});

test("the card of Orvlet's server shows passed and reported limits, Change limits restarts and Stop stops", async () => {
  const fake = ollamaPlatform(runningStatus(), { answering: true });
  const view = await mount(<PlatformProvider platform={fake.platform}><Page fake={fake} /></PlatformProvider>);
  try {
    assert.match(byTestId("ollama-server-summary").textContent ?? "", /Started by Orvlet/u);
    assert.equal(byTestId("ollama-server-value-numParallel").textContent, "4 · Ollama reports the same");
    assert.equal(byTestId("ollama-server-value-maxLoadedModels").textContent, "not set (Ollama's default) · Ollama chooses it");
    assert.equal(byTestId("ollama-server-value-maxQueue").textContent, "16 · Ollama reports 32, not 16");
    assert.equal(query('[data-testid="ollama-unreported-limits"]'), null);

    const scansBefore = fake.scans;
    await flush(() => byTestId("ollama-server-change").click());
    assert.equal(byTestId<HTMLInputElement>("ollama-server-limit-numParallel").value, "4");
    assert.equal(byTestId<HTMLInputElement>("ollama-server-limit-maxLoadedModels").value, "");
    assert.match(byTestId("ollama-server-limits-dialog").textContent ?? "", /limits of the last server Orvlet started[\s\S]*requests in progress end/u);
    await type("ollama-server-limit-numParallel", "6");
    await flush(() => byTestId<HTMLButtonElement>("ollama-server-limits-submit").click());
    await flush();
    assert.deepEqual(fake.starts, [{ limits: { numParallel: 6, maxQueue: 16 }, replaceRunning: true }]);
    assert.equal(query('[data-testid="ollama-server-limits-dialog"]'), null, "a successful restart closes the dialog");
    assert.equal(byTestId("ollama-server-value-numParallel").textContent, "6 · Ollama reports the same");
    assert.equal(fake.scans, scansBefore + 1, "the page looks again once, after the restarted server runs");

    await flush(() => byTestId("ollama-server-stop").click());
    await flush();
    assert.equal(fake.stops, 1);
    assert.equal(fake.scans, scansBefore + 2, "Stop is followed by a scan");
    assert.equal(query('[data-testid="local-runtime-ollama"]'), null, "no card claims a stopped server is running");
    assert.ok(query('[data-testid="ollama-server-start"]'), "Not running → Ollama offers Start with limits again");
  } finally {
    await view.unmount();
  }
});

test("an Ollama server Orvlet did not start keeps the note on how to choose its limits", async () => {
  // For example the Ollama app's server: Main's own server is stopped, yet Ollama answers.
  const fake = ollamaPlatform({ state: "stopped", baseUrl: BASE_URL, executablePath: "/opt/homebrew/bin/ollama", inherited: {} }, { answering: true });
  const view = await mount(<PlatformProvider platform={fake.platform}><Page fake={fake} /></PlatformProvider>);
  try {
    assert.equal(query('[data-testid="ollama-server-summary"]'), null);
    assert.match(byTestId("ollama-unreported-limits").textContent ?? "", /use Start with limits under Not running/u);
  } finally {
    await view.unmount();
  }
});

for (const variant of [
  { label: "as Main reports a restart", stopBetweenRestart: false },
  { label: "even with a stop reported in between", stopBetweenRestart: true },
]) {
  test(`a failed Change limits keeps its error and Ollama's output visible (${variant.label})`, async () => {
    const fake = ollamaPlatform(runningStatus(), { answering: true, stopBetweenRestart: variant.stopBetweenRestart });
    fake.failNextLaunch({
      message: "Ollama exited before it was ready (exit code 1).",
      logTail: ["Error: listen tcp 127.0.0.1:11434: bind: address already in use"],
    });
    const view = await mount(<PlatformProvider platform={fake.platform}><Page fake={fake} /></PlatformProvider>);
    try {
      await flush(() => byTestId("ollama-server-change").click());
      await type("ollama-server-limit-numParallel", "6");
      await flush(() => byTestId<HTMLButtonElement>("ollama-server-limits-submit").click());
      await flush();
      await flush();
      const dialog = byTestId("ollama-server-limits-dialog");
      assert.equal(dialog.querySelector('[role="alert"]')?.textContent, "Ollama exited before it was ready (exit code 1).", "the dialog keeps Main's error");
      assert.match(dialog.textContent ?? "", /Ollama's last output[\s\S]*address already in use/u);
      // The page looked again: nothing answers, so the card is gone and the Not running entry says why.
      assert.equal(query('[data-testid="local-runtime-ollama"]'), null);
      assert.match(byTestId("ollama-server-failure").textContent ?? "", /Ollama exited before it was ready \(exit code 1\)\./u);
      assert.doesNotMatch(pageText(), /quit this Ollama server/u, "no stale card asks to quit a server that is not running");

      await flush(() => {
        const cancel = [...dialog.querySelectorAll("button")].find((button) => button.textContent === "Cancel");
        cancel?.click();
      });
      assert.equal(query('[data-testid="ollama-server-limits-dialog"]'), null);
      assert.match(byTestId("ollama-server-failure").textContent ?? "", /exit code 1/u, "the failure stays on the page");
    } finally {
      await view.unmount();
    }
  });
}

test("an unexpected exit of Orvlet's server is shown without pressing Refresh", async () => {
  const fake = ollamaPlatform(runningStatus(), { answering: true });
  const view = await mount(<PlatformProvider platform={fake.platform}><Page fake={fake} /></PlatformProvider>);
  try {
    assert.ok(query('[data-testid="ollama-server-summary"]'));
    const scansBefore = fake.scans;
    await flush(() =>
      fake.exitUnexpectedly({ message: "Ollama stopped unexpectedly (exit code 3).", logTail: ["fatal error: runtime: out of memory"] }),
    );
    await flush();
    assert.equal(fake.scans, scansBefore + 1, "Main's broadcast makes the page look again");
    assert.equal(query('[data-testid="local-runtime-ollama"]'), null);
    const failure = byTestId("ollama-server-failure");
    assert.match(failure.textContent ?? "", /Ollama stopped unexpectedly \(exit code 3\)\./u);
    assert.match(failure.textContent ?? "", /out of memory/u);
    assert.doesNotMatch(pageText(), /quit this Ollama server/u);
  } finally {
    await view.unmount();
  }
});

test("the card flags providers whose saved Parallel requests exceed the server's limit after Change limits", async () => {
  const fast = provider("http://127.0.0.1:11434/v1", { maxParallelRequests: 6, providerName: "Ollama fast" });
  const fits = provider("http://localhost:11434", { maxParallelRequests: 2, providerName: "Ollama small" });
  const fake = ollamaPlatform(runningStatus({ limits: { numParallel: 8 }, reported: { numParallel: 8 } }), { answering: true });
  const view = await mount(<PlatformProvider platform={fake.platform}><Page fake={fake} providers={[fast, fits]} /></PlatformProvider>);
  try {
    assert.equal(query('[data-testid="ollama-server-stale-caps"]'), null, "6 and 2 both fit OLLAMA_NUM_PARALLEL=8");
    await flush(() => byTestId("ollama-server-change").click());
    await type("ollama-server-limit-numParallel", "4");
    await flush(() => byTestId<HTMLButtonElement>("ollama-server-limits-submit").click());
    await flush();
    const stale = byTestId("ollama-server-stale-caps");
    assert.match(
      stale.textContent ?? "",
      new RegExp(`${getProviderFormLabel(fast)}: Parallel requests 6 is higher than OLLAMA_NUM_PARALLEL=4`, "u"),
    );
    assert.doesNotMatch(stale.textContent ?? "", /Ollama small/u);
    assert.match(stale.textContent ?? "", /Read from server/u);
  } finally {
    await view.unmount();
  }
});

function provider(
  baseUrl: string,
  options: { maxParallelRequests?: number; providerName?: string } = {},
): ProviderSettingsFormProvider {
  return {
    templateId: "ollama",
    providerId: `p-${baseUrl}`,
    ...(options.providerName ? { providerName: options.providerName } : {}),
    enabled: true,
    executable: true,
    hasPersonalConfig: false,
    personalConfig: {},
    config: { api: { baseUrl, ...(options.maxParallelRequests !== undefined ? { maxParallelRequests: options.maxParallelRequests } : {}) } },
    models: [],
  } as unknown as ProviderSettingsFormProvider;
}

test("Read from server fills the limit Ollama reported for Orvlet's server and asks the Host otherwise", async () => {
  const fake = ollamaPlatform({
    state: "running",
    baseUrl: BASE_URL,
    inherited: {},
    limits: { numParallel: 4 },
    reported: { numParallel: 4, maxLoadedModels: 0, maxQueue: 512 },
  });
  let hostReads = 0;
  const services = {
    providerSettingsService: {
      readProviderParallelSlots: async () => {
        hostReads += 1;
        return { message: "Asked the Host." };
      },
    },
  } as unknown as IServiceAccessor;
  const field = (baseUrl: string) => (
    <PlatformProvider platform={fake.platform}>
      <ParallelRequestsField key={baseUrl} provider={provider(baseUrl)} onSave={async () => {}} />
    </PlatformProvider>
  );
  const view = await mount(field("http://127.0.0.1:11434/v1"), services);
  try {
    await flush(() => byTestId("model-provider-parallel-requests-read").click());
    await flush();
    assert.equal(byTestId<HTMLInputElement>("model-provider-parallel-requests-input").value, "4");
    assert.match(view.container.textContent ?? "", /Ollama reports OLLAMA_NUM_PARALLEL=4 \(requests each loaded model serves at once\)\./u);
    assert.equal(hostReads, 0, "Orvlet's own server is answered from Main's status");

    await view.render(field("http://127.0.0.1:8080/v1"));
    await flush(() => byTestId("model-provider-parallel-requests-read").click());
    await flush();
    assert.equal(hostReads, 1, "another server is asked through the Host as before");

    // A provider of another Host's settings (a remote workspace) is not on this Mac.
    await flush(() => registerBaseWorkspaceServices({ providerSettingsService: {} } as unknown as IServiceAccessor));
    await view.render(field("http://localhost:11434"));
    await flush(() => byTestId("model-provider-parallel-requests-read").click());
    await flush();
    assert.equal(hostReads, 2);
    assert.equal(byTestId<HTMLInputElement>("model-provider-parallel-requests-input").value, "");
  } finally {
    await flush(() => useRemoteWorkspaceSessionStore.setState({ baseServices: null }));
    await view.unmount();
  }
});

const HOST_OLLAMA_READING = {
  runtime: "ollama" as const,
  message:
    "Ollama's API does not report its effective OLLAMA_NUM_PARALLEL, OLLAMA_MAX_LOADED_MODELS, or OLLAMA_MAX_QUEUE values. If you know the parallel limit, enter it manually.",
};

test("Read from server suggests Start with limits only where this Mac's Ollama can be started by Orvlet", async () => {
  const fake = ollamaPlatform({ state: "stopped", baseUrl: BASE_URL, executablePath: "/opt/homebrew/bin/ollama", inherited: {} });
  const services = {
    providerSettingsService: { readProviderParallelSlots: async () => HOST_OLLAMA_READING },
  } as unknown as IServiceAccessor;
  const field = (platform: IPlatformService, baseUrl = "http://127.0.0.1:11434/v1") => (
    <PlatformProvider platform={platform}>
      <ParallelRequestsField key={baseUrl} provider={provider(baseUrl)} onSave={async () => {}} />
    </PlatformProvider>
  );
  const view = await mount(field(fake.platform), services);
  try {
    await flush(() => byTestId("model-provider-parallel-requests-read").click());
    await flush();
    const status = () => view.container.querySelector('[role="status"]')?.textContent ?? "";
    assert.match(status(), /enter it manually\. To let Orvlet know these limits, quit this Ollama server and use Start with limits in Settings → Local models\./u);

    // Without Main's Ollama bridge (web, other platforms) the hint would point nowhere.
    await view.render(field({} as IPlatformService));
    await flush(() => byTestId("model-provider-parallel-requests-read").click());
    await flush();
    assert.match(status(), /enter it manually\./u);
    assert.doesNotMatch(status(), /Start with limits/u);

    // A provider of another Host's settings runs on another machine.
    await flush(() => registerBaseWorkspaceServices({ providerSettingsService: {} } as unknown as IServiceAccessor));
    await view.render(field(fake.platform, "http://localhost:11434"));
    await flush(() => byTestId("model-provider-parallel-requests-read").click());
    await flush();
    assert.doesNotMatch(status(), /Start with limits/u);
  } finally {
    await flush(() => useRemoteWorkspaceSessionStore.setState({ baseServices: null }));
    await view.unmount();
  }
});

test("the provider field flags a saved limit above the parallel limit of Orvlet's Ollama server", async () => {
  const fake = ollamaPlatform(runningStatus({ limits: { numParallel: 4 }, reported: { numParallel: 4 } }));
  const services = { providerSettingsService: { readProviderParallelSlots: async () => HOST_OLLAMA_READING } } as unknown as IServiceAccessor;
  const view = await mount(
    <PlatformProvider platform={fake.platform}>
      <ParallelRequestsField provider={provider("http://127.0.0.1:11434/v1", { maxParallelRequests: 6 })} onSave={async () => {}} />
    </PlatformProvider>,
    services,
  );
  try {
    const warning = byTestId("model-provider-parallel-requests-stale");
    assert.match(
      warning.textContent ?? "",
      /Higher than OLLAMA_NUM_PARALLEL=4 of the Ollama server Orvlet started: requests beyond 4 wait in Ollama's queue instead of in Orvlet\. Use Read from server to update it\./u,
    );
    // Change limits raised Ollama's limit (Main's broadcast): the saved value fits again.
    await flush(() => fake.emit(runningStatus({ limits: { numParallel: 8 }, reported: { numParallel: 8 } })));
    assert.equal(query('[data-testid="model-provider-parallel-requests-stale"]'), null);
    // Orvlet's server stopped: nothing is known about whatever answers now, so nothing is claimed.
    await flush(() => fake.emit({ state: "stopped", baseUrl: BASE_URL, inherited: {}, limits: { numParallel: 2 } }));
    assert.equal(query('[data-testid="model-provider-parallel-requests-stale"]'), null);
    assert.ok(fake.statusReads.every((request) => request === undefined), "the field never asks Main to re-read the login shell");
  } finally {
    await view.unmount();
  }
});

test("only the page's Refresh asks Main to re-read the login-shell environment", async () => {
  const fake = ollamaPlatform({ state: "stopped", baseUrl: BASE_URL, executablePath: "/opt/homebrew/bin/ollama", inherited: {} });
  let controller: ReturnType<typeof useOllamaManagedServer> = null;
  function Probe() {
    controller = useOllamaManagedServer();
    return null;
  }
  const view = await mount(<PlatformProvider platform={fake.platform}><Probe /></PlatformProvider>);
  try {
    assert.deepEqual(fake.statusReads, [undefined], "mounting reads Main's status as it is");
    await flush(() => controller?.refresh());
    assert.deepEqual(fake.statusReads, [undefined, { refreshEnvironment: true }]);
  } finally {
    await view.unmount();
  }
});

/**
 * The Host side of Settings → Local models, enough for LocalModelsSection itself: no saved providers,
 * no engine, and a port scan that finds Ollama while `fake.answering`. Counts every scan.
 */
function localModelsHost(fake: FakeOllama) {
  const counts = { scans: 0, appLookups: 0, engineReads: 0 };
  const services = {
    providerSettingsService: {
      getView: async () => {
        throw new Error("Provider settings are not part of this test.");
      },
      onDidChange: () => ({ dispose() {} }),
      listLocalRuntimes: async () => {
        counts.scans += 1;
        return fake.answering ? [OLLAMA_RUNTIME] : [];
      },
      listLocalRuntimeApps: async () => {
        counts.appLookups += 1;
        return [];
      },
      getLocalMachineMemory: async () => ({ totalBytes: 16 * 1024 ** 3 }),
      onDidChangeLocalModelPull: () => ({ dispose() {} }),
      listLocalModelPulls: async () => [],
      getOrvletEngineState: async () => {
        counts.engineReads += 1;
        return { process: "unavailable", detail: "No engine in this test.", generation: 0 };
      },
    },
  } as unknown as IServiceAccessor;
  return { counts, services };
}

test("Settings → Local models looks once when opened: Main's status answers and the dialog never start another scan", async () => {
  const fake = ollamaPlatform({ state: "stopped", baseUrl: BASE_URL, executablePath: "/opt/homebrew/bin/ollama", inherited: {} });
  const host = localModelsHost(fake);
  const view = await mount(
    <OrvletIntlProvider>
      <PlatformProvider platform={fake.platform}>
        <LocalModelsSection />
      </PlatformProvider>
    </OrvletIntlProvider>,
    host.services,
  );
  try {
    for (let round = 0; round < 8; round += 1) await flush();
    assert.equal(host.counts.scans, 1, "opening the page is one request to look");
    assert.equal(host.counts.appLookups, 1);
    // The engine card reads once on mount and once for the page's first look (as before this row).
    const engineReadsOnOpen = host.counts.engineReads;
    assert.ok(engineReadsOnOpen <= 2, `the engine card read ${engineReadsOnOpen} times`);
    assert.deepEqual(fake.statusReads, [undefined, { refreshEnvironment: true }], "one status read and one environment re-read, not a loop");

    // Opening and closing the limits dialog is not a request to look either.
    await flush(() => byTestId("ollama-server-start-open").click());
    assert.ok(byTestId("ollama-server-limits-dialog"));
    await flush(() => {
      const cancel = [...byTestId("ollama-server-limits-dialog").querySelectorAll("button")].find((button) => button.textContent === "Cancel");
      cancel?.click();
    });
    for (let round = 0; round < 4; round += 1) await flush();
    assert.equal(host.counts.scans, 1);
    assert.equal(host.counts.engineReads, engineReadsOnOpen);
    assert.equal(fake.statusReads.length, 2);

    // Refresh looks once more and asks Main to re-read the environment once.
    await flush(() => byTestId<HTMLButtonElement>("local-models-refresh").click());
    for (let round = 0; round < 4; round += 1) await flush();
    assert.equal(host.counts.scans, 2);
    assert.deepEqual(fake.statusReads.slice(2), [{ refreshEnvironment: true }]);

    // Start with limits: the page looks again once the server runs, and shows its card.
    await flush(() => byTestId("ollama-server-start-open").click());
    await type("ollama-server-limit-numParallel", "4");
    await flush(() => byTestId<HTMLButtonElement>("ollama-server-limits-submit").click());
    for (let round = 0; round < 4; round += 1) await flush();
    assert.equal(host.counts.scans, 3, "one scan after the server settled in running");
    assert.match(byTestId("ollama-server-summary").textContent ?? "", /Started by Orvlet/u);
    assert.equal(fake.statusReads.length, 4, "the settled scan re-reads Main's status once");
  } finally {
    await view.unmount();
  }
});
