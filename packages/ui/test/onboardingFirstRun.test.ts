// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/onboardingFirstRun.test.ts
// First-run onboarding (specs/onboarding.md): the real OnboardingDialog, mounted as Root mounts it,
// with the real settings service and the real settings-sync service on a temporary home folder.
// On a fresh profile the welcome card appears with the privacy sentence; Get started opens the Your
// Mac step and Skip for now closes it and writes `settingsSyncFirstRunPromptHandled: true` to
// setting.json, and a later mount shows nothing. More options → Bring in chats from other agents opens the import wizard,
// and closing the dialog with its close button also records the flag.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { act, createElement } from "react";
import { JSDOM } from "jsdom";
import { createWelcomeSlashCommand } from "../src/onboarding/welcomeSlashCommand.js";

const DOM_GLOBALS = [
  "window",
  "document",
  "navigator",
  "customElements",
  "HTMLElement",
  "HTMLInputElement",
  "HTMLTextAreaElement",
  "HTMLButtonElement",
  "DocumentFragment",
  "Node",
  "NodeFilter",
  "Element",
  "Event",
  "FocusEvent",
  "MouseEvent",
  "PointerEvent",
  "KeyboardEvent",
  "CustomEvent",
  "MutationObserver",
  "getComputedStyle",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "IS_REACT_ACT_ENVIRONMENT",
  "ResizeObserver",
  "localStorage",
];

class NoLayoutResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

const home = await realpath(await mkdtemp(join(tmpdir(), "orvlet-onboarding-")));
const workspace = join(home, "project");
await mkdir(workspace, { recursive: true });
const priorHome = process.env.HOME;
const priorPolicy = process.env.ORVLET_MANAGED_POLICY_FILE;
process.env.HOME = home;
process.env.ORVLET_MANAGED_POLICY_FILE = join(home, "managed-settings.json");
const settingsFile = join(home, ".orvlet", "v2", "setting.json");

test.after(async () => {
  if (priorHome === undefined) delete process.env.HOME;
  else process.env.HOME = priorHome;
  if (priorPolicy === undefined) delete process.env.ORVLET_MANAGED_POLICY_FILE;
  else process.env.ORVLET_MANAGED_POLICY_FILE = priorPolicy;
  await rm(home, { recursive: true, force: true });
});

async function mountOnboarding(
  options: {
    workspacePath?: string;
    workspaceIdentity?: string;
    /** The remote workspace's own Host accessor; registered under `workspaceIdentity`. */
    remoteServices?: Record<string, unknown>;
    /** Override providerSettingsService methods for onboarding runtime / download handoff tests. */
    providerSettingsOverrides?: Record<string, unknown>;
    /** Simulate hosts without local Python training support (e.g. OrvletMac WKWebView / web). */
    trainingAvailable?: boolean;
  } = {},
) {
  const dom = new JSDOM("<!doctype html><div id='root'></div>", { url: "http://localhost", pretendToBeVisual: true });
  // JSDOM has no media queries; the store only listens for the system theme.
  dom.window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
  })) as never;
  const prior = new Map(DOM_GLOBALS.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  for (const name of DOM_GLOBALS) {
    let value =
      name === "IS_REACT_ACT_ENVIRONMENT"
        ? true
        : name === "ResizeObserver"
          ? NoLayoutResizeObserver
          : (dom.window as unknown as Record<string, unknown>)[name];
    if (["getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame"].includes(name))
      value = (value as (...args: unknown[]) => unknown).bind(dom.window);
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  const { createRoot } = await import("react-dom/client");
  const { createSettingService, createSettingsSyncService } = await import("@orvlet/services/node");
  const { ServiceProvider } = await import("../src/hooks/useServices.js");
  const { PlatformProvider } = await import("../src/hooks/usePlatform.js");
  const { OrvletIntlProvider } = await import("../src/i18n/IntlProvider.js");
  const { StoreProvider, useOrvletStore } = await import("../src/store/StoreProvider.js");
  const { TabStoreProvider, useTabStoreApi } = await import("../src/store/TabStoreProvider.js");
  const { OnboardingDialog } = await import("../src/onboarding/OnboardingDialog.js");

  const settingService = createSettingService();
  const broadcastService = { send: async () => undefined, subscribe: () => () => undefined, onMessage: () => () => undefined };
  const welcomeImportCalls: string[][] = [];
  const services = {
    settingService,
    settingsSyncService: createSettingsSyncService({ settingService }),
    broadcastService,
    orvletAgentService: { syncAppRuntimePreferences: async () => undefined },
    orvletSessionService: {},
    // The session scan asks the agent for Claude Code history; this profile has none.
    orvletTaskService: {
      scanImportableClaudeSessions: async () => [],
      // Row 3197: the wizard's project step is available; it asks for discovery only when opened.
      discoverWelcomeProjects: async () => ({
        projects: [],
        missingRoots: [],
        scannedSessions: 0,
        unexaminedSessions: 0,
        unassignedSessions: 0,
      }),
      importWelcomeProjects: async (params: { workspacePaths: string[] }) => {
        welcomeImportCalls.push(params.workspacePaths);
        return {
          projects: [],
          unavailableProjects: [],
          importedCount: 0,
          skippedCount: 0,
          refusedCount: 0,
          messageCount: 0,
        };
      },
    },
    // The Your Mac step reads this Mac's memory through the provider settings service (P1-2).
    providerSettingsService: {
      getLocalMachineMemory: async () => ({ totalBytes: 16 * 1024 ** 3 }),
      listOrvletEngineModels: async () => [],
      listOrvletEngineDownloads: async () => [],
      ...options.providerSettingsOverrides,
    },
  };
  if (options.remoteServices && options.workspaceIdentity) {
    const {
      bindRemoteWorkspaceIdentity,
      bindRemoteWorkspacePath,
      registerBaseWorkspaceServices,
      registerRemoteWorkspaceSession,
    } = await import("../src/store/remoteWorkspaceSessionStore.js");
    registerBaseWorkspaceServices(services as never);
    registerRemoteWorkspaceSession({
      sessionId: "welcome-remote-session",
      services: options.remoteServices as never,
    });
    bindRemoteWorkspacePath(options.workspacePath ?? workspace, "welcome-remote-session");
    bindRemoteWorkspaceIdentity(options.workspaceIdentity, "welcome-remote-session");
  }
  let requestOnboardingDialog:
    | ((entry?: "migration" | "runtime" | "welcome-wizard" | "model") => void)
    | null = null;
  let readTabStore: (() => { tabs: Array<{ kind: string; id: string }>; activeTabId: string | null }) | null = null;
  function WelcomeRequestProbe() {
    requestOnboardingDialog = useOrvletStore((state) => state.requestOnboardingDialog);
    const tabStoreApi = useTabStoreApi();
    readTabStore = () => tabStoreApi.getState() as { tabs: Array<{ kind: string; id: string }>; activeTabId: string | null };
    return null;
  }
  const root = createRoot(dom.window.document.getElementById("root")!);
  await act(async () =>
    root.render(
      createElement(
        ServiceProvider,
        { services: services as never },
        createElement(
          PlatformProvider,
          {
            platform: (options.trainingAvailable === false
              ? {}
              : { trainAndExport: async () => ({ ok: true }) }) as never,
          },
          createElement(
            StoreProvider,
            { broadcastService: broadcastService as never },
            createElement(
              TabStoreProvider,
              null,
              createElement(
                OrvletIntlProvider,
                null,
                createElement(WelcomeRequestProbe),
                createElement(OnboardingDialog, {
                  workspacePath: options.workspacePath ?? workspace,
                  ...(options.workspaceIdentity
                    ? { workspaceIdentity: options.workspaceIdentity }
                    : {}),
                  isDesktop: true,
                }),
              ),
            ),
          ),
        ),
      ),
    ),
  );
  const body = () => dom.window.document.body;
  const text = () => body().textContent ?? "";
  const settle = async (predicate: () => boolean, label: string) => {
    for (let i = 0; i < 300; i++) {
      if (predicate()) return;
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
    }
    assert.fail(`${label}: ${text().slice(0, 1500)}`);
  };
  const button = (label: string) =>
    [...body().querySelectorAll("button")].find((entry) => entry.textContent?.trim() === label || entry.getAttribute("aria-label") === label);
  const click = async (label: string) => {
    await settle(() => Boolean(button(label)), `button ${label}`);
    await act(async () => button(label)!.click());
  };
  // The welcome card keeps its secondary routes under a closed "More options" disclosure.
  const clickMoreOption = async (label: string) => {
    if (!button(label)) await click("More options");
    await click(label);
  };
  const dialogOpen = () => Boolean(body().querySelector('[role="dialog"]'));
  const unmount = async () => {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
    });
    await act(async () => root.unmount());
    await new Promise((resolve) => setTimeout(resolve, 50));
    dom.window.close();
    for (const name of DOM_GLOBALS) {
      const descriptor = prior.get(name);
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  };
  const requestWelcomeWizard = async () => {
    await act(async () => requestOnboardingDialog?.("welcome-wizard"));
  };
  const requestDialogEntry = (entry?: "migration" | "runtime" | "welcome-wizard" | "model") =>
    requestOnboardingDialog?.(entry);
  return {
    body,
    text,
    settle,
    click,
    clickMoreOption,
    button,
    dialogOpen,
    unmount,
    requestWelcomeWizard,
    requestOnboardingDialog: requestDialogEntry,
    readTabStore: () => readTabStore?.() ?? { tabs: [], activeTabId: null },
    welcomeImportCalls,
  };
}

async function handledFlag(): Promise<unknown> {
  const raw = await readFile(settingsFile, "utf8").catch(() => "{}");
  return (JSON.parse(raw) as Record<string, unknown>).settingsSyncFirstRunPromptHandled;
}

test("the welcome card appears once on a fresh profile, and Get started then Skip for now completes it", async () => {
  assert.equal(await handledFlag(), undefined, "a fresh profile has not seen onboarding");
  const first = await mountOnboarding();
  try {
    await first.settle(() => first.text().includes("Welcome to Orvlet") && first.dialogOpen(), "welcome dialog");
    assert.ok(first.body().querySelector('[data-testid="welcome-card"]'), "the single welcome card is shown (P1-1)");
    const privacy = first.body().querySelector('[data-testid="welcome-privacy-line"]')?.textContent ?? "";
    assert.ok(privacy.includes("stay on it") && privacy.includes("There is no telemetry"), privacy);
    assert.equal(first.body().querySelector('section[aria-label="Tips"]'), null, "the classic tips list retired with the classic layout (P6-3)");
    assert.doesNotMatch(first.text(), /Choose models and providers in Settings/u);
    await first.click("Get started");
    await first.settle(() => Boolean(first.body().querySelector('[data-testid="first-model-card"]')), "Your Mac step");
    assert.equal(await handledFlag(), undefined, "Get started alone does not complete onboarding");
    assert.equal(
      Object.hasOwn(JSON.parse(await readFile(settingsFile, "utf8").catch(() => "{}")) as object, "orvletSetupProfile"),
      false,
      "showing and leaving the welcome card writes no setup profile",
    );
    await first.click("Skip for now");
    await first.settle(() => !first.dialogOpen(), "dialog closed");
    await first.settle(() => true, "flush");
    for (let i = 0; i < 50 && (await handledFlag()) !== true; i++) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(await handledFlag(), true, "closing records that onboarding was seen");
  } finally {
    await first.unmount();
  }

  const again = await mountOnboarding();
  try {
    await again.settle(() => true, "mounted");
    await new Promise((resolve) => setTimeout(resolve, 300));
    await again.settle(() => true, "idle");
    assert.equal(again.dialogOpen(), false, "the dialog is not shown again");
    assert.doesNotMatch(again.text(), /Welcome to Orvlet/u);
  } finally {
    await again.unmount();
  }
});

test("Bring in chats from other agents opens the import wizard, and the close button also completes onboarding", async () => {
  await rm(settingsFile, { force: true });
  const view = await mountOnboarding();
  try {
    await view.settle(() => view.text().includes("Welcome to Orvlet") && view.dialogOpen(), "welcome dialog");
    await view.clickMoreOption("Bring in chats from other agents");
    await view.settle(() => view.text().includes("Sessions") && view.text().includes("AGENTS.md"), "wizard steps");
    assert.equal(await handledFlag(), undefined, "opening the wizard does not complete onboarding");
    // Row 1623 entry point: the Conversations step follows Sessions and hosts the import wizard
    // (opened on Codex); entering it imports nothing.
    assert.ok(view.text().includes("Conversations"), "the Conversations step is listed");
    await view.click("Continue");
    await view.settle(() => view.text().includes("Import conversations"), "conversation import step");
    assert.ok(view.text().includes("Codex"), "the wizard offers the Codex source");
    await view.click("Close");
    await view.settle(() => !view.dialogOpen(), "dialog closed");
    for (let i = 0; i < 50 && (await handledFlag()) !== true; i++) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(await handledFlag(), true);
  } finally {
    await view.unmount();
  }
});

test("a remote workspace's readiness and discovery use its own Host, never the local base Host", async () => {
  await rm(settingsFile, { force: true });
  const remoteCalls: string[] = [];
  const remoteServices = {
    agentLauncherService: {
      async listTerminalAgents() {
        remoteCalls.push("agents");
        return [
          {
            id: "claude-code",
            title: "Claude Code",
            command: "claude",
            installed: true,
            installHint: "Install Claude Code",
          },
          { id: "codex", title: "Codex", command: "codex", installed: false, installHint: "Install Codex" },
          { id: "pi", title: "Pi", command: "pi", installed: false, installHint: "Install Pi" },
        ];
      },
    },
    orvletTaskService: {
      async discoverWelcomeProjects() {
        remoteCalls.push("discover");
        return {
          projects: [],
          missingRoots: [],
          scannedSessions: 0,
          unexaminedSessions: 0,
          unassignedSessions: 0,
        };
      },
      async importWelcomeProjects() {
        remoteCalls.push("import");
        return {
          projects: [],
          unavailableProjects: [],
          importedCount: 0,
          skippedCount: 0,
          refusedCount: 0,
          messageCount: 0,
        };
      },
    },
  };
  const view = await mountOnboarding({
    workspacePath: "/remote/project",
    workspaceIdentity: "ssh:remote-one:/remote/project",
    remoteServices,
  });
  try {
    await view.settle(
      () => view.text().includes("Welcome to Orvlet") && view.dialogOpen(),
      "welcome dialog",
    );
    await view.clickMoreOption("Set up agents and projects");
    await view.settle(() => view.text().includes("Check your coding agents"), "welcome wizard");
    const claudeRow = () => view.body().querySelector('[data-testid="welcome-agent-claude-code"]');
    for (let i = 0; i < 100 && claudeRow()?.getAttribute("data-state") !== "installed"; i++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(
      claudeRow()?.getAttribute("data-state"),
      "installed",
      "readiness came from the remote Host's catalog",
    );
    assert.ok(remoteCalls.includes("agents"));
    await view.click("Continue");
    await view.settle(() => remoteCalls.includes("discover"), "remote project discovery");
    assert.ok(remoteCalls.includes("discover"), "project discovery also used the remote Host");
  } finally {
    await view.unmount();
  }
});

test("the first-run button and the real /welcome command both open the welcome wizard; Close imports nothing", async () => {
  await rm(settingsFile, { force: true });
  const view = await mountOnboarding();
  try {
    await view.settle(() => view.text().includes("Welcome to Orvlet") && view.dialogOpen(), "welcome dialog");
    // Row 3197: the first-run card's own click path opens the wizard, not only the store action.
    await view.click("More options");
    await view.settle(
      () => Boolean(view.body().querySelector('[data-testid="welcome-setup-agents"]')),
      "welcome wizard entry",
    );
    await view.clickMoreOption("Set up agents and projects");
    await view.settle(() => view.text().includes("Check your coding agents"), "welcome wizard");
    assert.ok(view.body().querySelector('[data-testid="welcome-wizard"]'), "the wizard surface is shown");
    assert.equal(await handledFlag(), undefined, "opening the wizard does not complete onboarding");
    await view.click("Close");
    await view.settle(() => !view.dialogOpen(), "dialog closed");
    for (let i = 0; i < 50 && (await handledFlag()) !== true; i++) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(await handledFlag(), true, "Close records the once-only flag");
    assert.deepEqual(view.welcomeImportCalls, [], "Close imported nothing");

    // Run the command definition the composer registers for `/welcome` against the live store.
    const command = createWelcomeSlashCommand((entry) => view.requestOnboardingDialog(entry));
    assert.equal(command.value, "welcome");
    await act(async () => command.run());
    await view.settle(() => view.text().includes("Check your coding agents"), "welcome wizard reopened");
    assert.ok(view.body().querySelector('[data-testid="welcome-wizard"]'), "`/welcome` reopens the wizard");
  } finally {
    await view.unmount();
  }
});

test("Use an API key and Use a cloud model default to the cloud provider route and open Models -> Model settings cleanly", async () => {
  await rm(settingsFile, { force: true });
  const { addPendingSettingsSectionListener } = await import("../src/lib/settingsNavigation.js");
  const view = await mountOnboarding();
  const openedSections: string[] = [];
  const stopListening = addPendingSettingsSectionListener((section) => openedSections.push(section));
  try {
    await view.settle(() => view.text().includes("Welcome to Orvlet") && view.dialogOpen(), "welcome dialog");
    assert.match(view.text(), /Training tools can be added later in Models\./u, "welcome card points to the Models sidebar destination");

    // 1. Clicking "Use a cloud model" from Your Mac defaults to cloud/other and Back returns to Your Mac.
    await view.click("Get started");
    await view.settle(() => Boolean(view.body().querySelector('[data-testid="first-model-card"]')), "Your Mac step");
    await view.click("Use a cloud model");
    await view.settle(() => Boolean(view.body().querySelector('[data-testid="onboarding-runtime"]')), "runtime step");
    const otherRadio = view.body().querySelector<HTMLInputElement>('[data-testid="onboarding-runtime-other"]')!;
    const engineRadio = view.body().querySelector<HTMLInputElement>('[data-testid="onboarding-runtime-engine"]')!;
    assert.equal(otherRadio.checked, true, "Use a cloud model defaults to cloud/custom provider, not local engine");
    assert.equal(engineRadio.checked, false);
    assert.ok(view.body().querySelector('[data-testid="onboarding-open-model-settings"]'), "direct Open Model settings CTA is shown");
    await view.click("Back");
    await view.settle(() => Boolean(view.body().querySelector('[data-testid="first-model-card"]')), "back to Your Mac");

    // 2. Re-open from Welcome -> More options -> "Use an API key" -> click "Open Model settings".
    await view.click("Skip for now");
    await view.settle(() => !view.dialogOpen(), "closed");
    for (let i = 0; i < 50 && (await handledFlag()) !== true; i++) await new Promise((resolve) => setTimeout(resolve, 20));
  } finally {
    stopListening();
    await view.unmount();
  }

  await rm(settingsFile, { force: true });
  const second = await mountOnboarding();
  const secondOpened: string[] = [];
  const stopSecond = addPendingSettingsSectionListener((section) => secondOpened.push(section));
  try {
    await second.settle(() => second.text().includes("Welcome to Orvlet") && second.dialogOpen(), "welcome dialog");
    await second.clickMoreOption("Use an API key");
    await second.settle(() => Boolean(second.body().querySelector('[data-testid="onboarding-runtime"]')), "runtime step");
    const otherRadio = second.body().querySelector<HTMLInputElement>('[data-testid="onboarding-runtime-other"]')!;
    assert.equal(otherRadio.checked, true, "Use an API key defaults to cloud/custom provider");
    assert.match(second.body().querySelector('[data-testid="onboarding-settings-hint"]')?.textContent ?? "", /Models → Model settings/u);
    assert.equal(await handledFlag(), undefined, "viewing the cloud setup does not prematurely complete onboarding");

    await second.click("Open Model settings");
    await second.settle(() => !second.dialogOpen(), "dialog closes on handoff");
    assert.deepEqual(secondOpened, ["modelProvider"], "sets pending settings navigation intent to modelProvider");
    const tabState = second.readTabStore();
    assert.ok(
      tabState.tabs.some((tab) => tab.kind === "settings" && tab.id === tabState.activeTabId),
      "opens and activates the Settings/Models tab",
    );
    for (let i = 0; i < 50 && (await handledFlag()) !== true; i++) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(await handledFlag(), true, "opening Model settings records first-run completion");
  } finally {
    stopSecond();
    await second.unmount();
  }
});

test("OnboardingRuntimeView uses real local machine memory for Orvlet Engine fit checks", async () => {
  await rm(settingsFile, { force: true });
  let memoryReads = 0;
  const view = await mountOnboarding({
    providerSettingsOverrides: {
      getLocalMachineMemory: async () => {
        memoryReads += 1;
        return { totalBytes: 64 * 1024 ** 3 };
      },
      listOrvletEngineModels: async () => [],
      listOrvletEngineDownloads: async () => [],
    },
  });
  try {
    await view.settle(() => view.dialogOpen(), "welcome dialog");
    await act(async () => view.requestOnboardingDialog("runtime"));
    await view.settle(() => Boolean(view.body().querySelector('[data-testid="onboarding-runtime"]')), "runtime view");
    const engineRadio = view.body().querySelector<HTMLInputElement>('[data-testid="onboarding-runtime-engine"]')!;
    assert.equal(engineRadio.checked, true, "requestOnboardingDialog('runtime') keeps Orvlet Engine default");
    await view.click("Continue");
    await view.settle(() => Boolean(view.body().querySelector('[data-testid="onboarding-model-rows"]')), "model rows");
    await view.settle(
      () => {
        const fastBtn = view.body().querySelector<HTMLButtonElement>('[data-testid="onboarding-download-fast"]');
        return Boolean(fastBtn && !fastBtn.disabled);
      },
      "64 GB Mac enables Fast download once memory resolves",
    );
    assert.ok(memoryReads >= 1, "reads local machine memory");
    assert.ok(view.body().querySelector('[data-testid="first-model-card"]'), "the engine page shows the memory-fitted card");
    const fastBtn = view.body().querySelector<HTMLButtonElement>('[data-testid="onboarding-download-fast"]')!;
    const comparisonBtn = view.body().querySelector<HTMLButtonElement>('[data-testid="onboarding-download-comparison"]')!;
    assert.equal(fastBtn.disabled, false, "Fast (48 GB min) fits on 64 GB Mac");
    assert.equal(comparisonBtn.disabled, false, "Comparison (32 GB min) fits on 64 GB Mac");
    assert.equal(
      view.body().querySelector('[data-testid="onboarding-download-deep"]'),
      null,
      "Deep (128 GB min) is left out on a 64 GB Mac instead of shown disabled",
    );
    assert.doesNotMatch(view.text(), /memory could not be read/u);
  } finally {
    await view.unmount();
  }
});

test("FirstModelStep registers the downloaded model and queues requestComposerModelHandoff only after user clicks Get it", async () => {
  await rm(settingsFile, { force: true });
  const { clearPendingComposerModelHandoff, peekPendingComposerModelHandoff, takePendingComposerModelHandoff } =
    await import("../src/lib/composerModelHandoff.js");
  clearPendingComposerModelHandoff();

  let startedDownloads = 0;
  let createdProviders = 0;
  let addedModels: string[] = [];
  let downloadPhase: "downloading" | "completed" = "downloading";
  const downloadRecord = () => ({
    id: "dl-first-1",
    source: "huggingface",
    repository: "mlx-community/Qwen3-4B-4bit",
    revision: "main",
    format: "mlx",
    displayName: "Qwen3 4B",
    license: { spdx: "Apache-2.0", state: "permissive", summary: "Apache 2.0" },
    totalBytes: 2_400_000_000,
    destinationPath: "/tmp/models/Qwen3-4B-4bit",
    phase: downloadPhase,
    receivedBytes: downloadPhase === "completed" ? 2_400_000_000 : 600_000_000,
    reusedBytes: 0,
    createdAt: 1,
    updatedAt: 2,
    installedModelId: "orvlet/mlx-community--Qwen3-4B-4bit",
  });

  let providerView = {
    revision: 1,
    providerOrder: [] as string[],
    providerTemplates: [
      {
        templateId: "orvlet-engine",
        templateNameMap: { "en-US": "Orvlet Engine" },
        config: { api: { type: "openai-chat-completions", baseUrl: "http://127.0.0.1:0/v1" } },
      },
    ],
    providers: [] as Array<Record<string, unknown>>,
  };

  const view = await mountOnboarding({
    providerSettingsOverrides: {
      getLocalMachineMemory: async () => ({ totalBytes: 16 * 1024 ** 3, chipName: "Apple M4" }),
      getOrvletEngineState: async () => ({ process: "stopped" as const, generation: 1 }),
      startOrvletEngineDownload: async () => {
        startedDownloads += 1;
        downloadPhase = "completed";
        return { ...downloadRecord(), phase: "downloading" };
      },
      listOrvletEngineDownloads: async () => [downloadRecord()],
      listOrvletEngineModels: async () => [
        {
          id: "orvlet/mlx-community--Qwen3-4B-4bit",
          name: "Qwen3-4B-4bit",
          source: "orvlet",
          format: "mlx",
          path: "/tmp/models/Qwen3-4B-4bit",
          sizeBytes: 2_400_000_000,
          kind: "chat",
          readiness: "ready",
          contextTokens: 32_768,
          capabilities: ["text", "tools"],
        },
      ],
      getView: async () => providerView,
      createPersonalProvider: async () => {
        createdProviders += 1;
        const providerId = "orvlet-engine-1";
        providerView = {
          ...providerView,
          revision: providerView.revision + 1,
          providers: [
            {
              providerId,
              templateId: "orvlet-engine",
              providerName: "Orvlet Engine",
              enabled: true,
              executable: true,
              personalConfig: {},
              effectiveConfig: {},
              issues: [],
              models: [],
            },
          ],
        };
        return { providerId, view: providerView };
      },
      savePersonalProviderOverlay: async () => providerView,
      addDiscoveredModels: async (_providerId: string, _runtime: string, models: Array<{ modelId: string }>) => {
        addedModels = models.map((m) => m.modelId);
        providerView = {
          ...providerView,
          revision: providerView.revision + 1,
          providers: providerView.providers.map((p) => ({
            ...p,
            models: models.map((m) => ({ modelId: m.modelId, enabled: true })),
          })),
        };
        return providerView;
      },
      addPersonalModel: async () => providerView,
      setPersonalModelEnabled: async () => providerView,
    },
  });
  try {
    await view.settle(() => view.text().includes("Welcome to Orvlet") && view.dialogOpen(), "welcome dialog");
    await view.click("Get started");
    await view.settle(() => Boolean(view.body().querySelector('[data-testid="first-model-get"]')), "Get it button");
    assert.equal(startedDownloads, 0, "mounting Your Mac never starts a download without user click");
    assert.equal(peekPendingComposerModelHandoff(workspace), null, "no composer handoff before download");

    await view.click("Get it");
    await view.settle(() => Boolean(view.body().querySelector('[data-testid="first-model-ready"]')), "download completed");
    assert.equal(startedDownloads, 1);
    assert.equal(createdProviders, 1, "registers Orvlet Engine provider for the downloaded model");
    assert.deepEqual(addedModels, ["orvlet/mlx-community--Qwen3-4B-4bit"]);

    const handoff = takePendingComposerModelHandoff(workspace);
    assert.ok(handoff, "post-download completion dispatches requestComposerModelHandoff");
    assert.equal(handoff.providerId, "orvlet-engine-1");
    assert.equal(handoff.modelId, "orvlet/mlx-community--Qwen3-4B-4bit");

    await view.click("Start");
    await view.settle(() => !view.dialogOpen(), "Start closes onboarding");
    for (let i = 0; i < 50 && (await handledFlag()) !== true; i++) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(await handledFlag(), true, "Start preserves first-run completion state");
  } finally {
    clearPendingComposerModelHandoff();
    await view.unmount();
  }
});

test("first-run rank 5: nothing on this Mac is probed before Get started", async () => {
  await rm(settingsFile, { force: true });
  let probes = 0;
  let engineListings = 0;
  const view = await mountOnboarding({
    providerSettingsOverrides: {
      listLocalRuntimes: async () => {
        probes += 1;
        return [];
      },
      listOrvletEngineModels: async () => {
        engineListings += 1;
        return [];
      },
    },
  });
  try {
    await view.settle(() => view.text().includes("Welcome to Orvlet") && view.dialogOpen(), "welcome dialog");
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(probes, 0, "the welcome card probes nothing");
    assert.equal(engineListings, 0, "the welcome card lists no engine models");
    await view.click("Get started");
    await view.settle(() => probes > 0 && engineListings > 0, "the Your Mac step looks for models already here");
  } finally {
    await view.unmount();
  }
});

test("first-run rank 6: requestOnboardingDialog('model') reopens the first-model card after first run was handled", async () => {
  await rm(settingsFile, { force: true });
  const first = await mountOnboarding();
  try {
    await first.settle(() => first.text().includes("Welcome to Orvlet") && first.dialogOpen(), "welcome dialog");
    await first.click("Close");
    await first.settle(() => !first.dialogOpen(), "closed");
    for (let i = 0; i < 50 && (await handledFlag()) !== true; i++) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(await handledFlag(), true, "first run is handled");
  } finally {
    await first.unmount();
  }
  const again = await mountOnboarding();
  try {
    await new Promise((resolve) => setTimeout(resolve, 200));
    await again.settle(() => true, "idle");
    assert.equal(again.dialogOpen(), false, "a handled profile shows nothing by itself");
    await act(async () => again.requestOnboardingDialog("model"));
    await again.settle(
      () => again.dialogOpen() && Boolean(again.body().querySelector('[data-testid="first-model-card"]')),
      "first-model card reopened",
    );
    assert.equal(again.body().querySelector('[data-testid="welcome-card"]'), null, "it opens on the first-model view, not the welcome card");
  } finally {
    await again.unmount();
  }
});

test("first-run rank 6: a click outside the welcome card does not end first run", async () => {
  await rm(settingsFile, { force: true });
  const { shouldIgnoreOutsideInteraction } = await import("../src/onboarding/OnboardingDialog.js");
  assert.equal(shouldIgnoreOutsideInteraction("welcome"), true);
  assert.equal(shouldIgnoreOutsideInteraction("model"), false);
  const view = await mountOnboarding();
  try {
    await view.settle(() => view.text().includes("Welcome to Orvlet") && view.dialogOpen(), "welcome dialog");
    // Radix registers its outside-pointer listener one tick after the dialog mounts.
    await new Promise((resolve) => setTimeout(resolve, 50));
    const outside = view.body().ownerDocument.createElement("div");
    view.body().appendChild(outside);
    await act(async () => {
      outside.dispatchEvent(new (view.body().ownerDocument.defaultView!.MouseEvent)("pointerdown", { bubbles: true }));
      outside.dispatchEvent(new (view.body().ownerDocument.defaultView!.MouseEvent)("click", { bubbles: true }));
    });
    await new Promise((resolve) => setTimeout(resolve, 150));
    await view.settle(() => true, "flush");
    assert.equal(view.dialogOpen(), true, "the welcome card stays open");
    assert.equal(await handledFlag(), undefined, "markFirstRunPromptHandled was not called");
    // Control: the same outside pointer-down on the Your Mac step does close, so the check above is not vacuous.
    await view.click("Get started");
    await view.settle(() => Boolean(view.body().querySelector('[data-testid="first-model-card"]')), "Your Mac step");
    await new Promise((resolve) => setTimeout(resolve, 50));
    await act(async () => {
      outside.dispatchEvent(new (view.body().ownerDocument.defaultView!.MouseEvent)("pointerdown", { bubbles: true }));
    });
    await view.settle(() => !view.dialogOpen(), "outside click closes the Your Mac step");
  } finally {
    await view.unmount();
  }
});

function firstRunDownloadOverrides(calls: string[]) {
  const record = (phase: string) => ({
    id: "dl-close-1",
    source: "huggingface",
    repository: "mlx-community/Qwen3-4B-4bit",
    revision: "main",
    format: "mlx",
    displayName: "Qwen3 4B",
    license: { spdx: "Apache-2.0", state: "permissive", summary: "Apache 2.0" },
    totalBytes: 2_400_000_000,
    destinationPath: "/tmp/models/Qwen3-4B-4bit",
    phase,
    receivedBytes: 600_000_000,
    reusedBytes: 0,
    createdAt: 1,
    updatedAt: 2,
  });
  return {
    getLocalMachineMemory: async () => ({ totalBytes: 16 * 1024 ** 3, freeDiskBytes: 500 * 1000 ** 3 }),
    getOrvletEngineState: async () => ({ process: "stopped" as const, generation: 1 }),
    startOrvletEngineDownload: async () => record("downloading"),
    listOrvletEngineDownloads: async () => [record("downloading")],
    controlOrvletEngineDownload: async (action: string) => {
      calls.push(action);
      return record(action === "cancel" ? "cancelled" : "downloading");
    },
  };
}

async function startDownloadAndQueue(view: Awaited<ReturnType<typeof mountOnboarding>>, message: string) {
  await view.settle(() => view.text().includes("Welcome to Orvlet") && view.dialogOpen(), "welcome dialog");
  await view.click("Get started");
  await view.settle(() => {
    const get = view.body().querySelector<HTMLButtonElement>('[data-testid="first-model-get"]');
    return Boolean(get && !get.disabled);
  }, "Get it enabled");
  await view.click("Get it");
  await view.settle(() => Boolean(view.body().querySelector('[data-testid="first-model-message"]')), "message box during download");
  assert.ok(view.button("Continue in background"), "Skip for now reads Continue in background while downloading");
  const textarea = view.body().querySelector<HTMLTextAreaElement>('[data-testid="first-model-message"]')!;
  const win = view.body().ownerDocument.defaultView!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(win.HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, message);
    textarea.dispatchEvent(new win.Event("input", { bubbles: true }));
  });
  await view.click("Queue");
  await view.settle(() => Boolean(view.body().querySelector('[data-testid="first-model-queued"]')), "message queued");
}

function captureComposerPrefill(view: Awaited<ReturnType<typeof mountOnboarding>>) {
  const prefills: Array<{ prompt: string; submit?: boolean; workspacePath: string }> = [];
  view.body().ownerDocument.defaultView!.addEventListener("orvlet:start-suggested-task", (event) => {
    prefills.push((event as CustomEvent).detail);
    event.preventDefault();
  });
  return prefills;
}

test("first-run rank 15: closing during a download asks keep, cancel or stay; keep downloading returns the queued text to the composer", async () => {
  await rm(settingsFile, { force: true });
  const controls: string[] = [];
  const view = await mountOnboarding({ providerSettingsOverrides: firstRunDownloadOverrides(controls) });
  try {
    const prefills = captureComposerPrefill(view);
    await startDownloadAndQueue(view, "Summarize this project");
    await view.click("Close");
    await view.settle(() => Boolean(view.body().querySelector('[data-testid="first-model-close-confirm"]')), "three-choice confirmation");
    assert.equal(view.dialogOpen(), true, "the dialog stays open while it asks");
    assert.ok(view.button("Keep downloading") && view.button("Cancel download") && view.button("Stay here"));

    await view.click("Stay here");
    await view.settle(() => !view.body().querySelector('[data-testid="first-model-close-confirm"]'), "stay hides the question");
    assert.equal(view.dialogOpen(), true);
    assert.ok(view.body().querySelector('[data-testid="first-model-queued"]'), "the queued message is still held");

    await view.click("Close");
    await view.settle(() => Boolean(view.button("Keep downloading")), "asked again");
    await view.click("Keep downloading");
    await view.settle(() => !view.dialogOpen(), "closed");
    assert.deepEqual(controls, [], "keep downloading neither cancels nor pauses");
    assert.equal(prefills.length, 1, "the queued text went back to the composer once");
    assert.equal(prefills[0]!.prompt, "Summarize this project");
    assert.equal(prefills[0]!.submit, false, "it is a draft, never sent");
    assert.equal(prefills[0]!.workspacePath, workspace);
  } finally {
    await view.unmount();
  }
});

test("first-run rank 15: Cancel download cancels through the engine and still returns the queued text", async () => {
  await rm(settingsFile, { force: true });
  const controls: string[] = [];
  const view = await mountOnboarding({ providerSettingsOverrides: firstRunDownloadOverrides(controls) });
  try {
    const prefills = captureComposerPrefill(view);
    await startDownloadAndQueue(view, "Hello");
    await view.click("Close");
    await view.click("Cancel download");
    await view.settle(() => !view.dialogOpen(), "closed");
    assert.deepEqual(controls, ["cancel"]);
    assert.deepEqual(prefills.map((entry) => entry.prompt), ["Hello"]);
  } finally {
    await view.unmount();
  }
});

async function openEnginePage(memoryBytes: number) {
  const view = await mountOnboarding({
    providerSettingsOverrides: {
      getLocalMachineMemory: async () => ({ totalBytes: memoryBytes, freeDiskBytes: 500 * 1000 ** 3 }),
      getOrvletEngineState: async () => ({ process: "stopped" as const, generation: 1 }),
      listOrvletEngineModels: async () => [],
      listOrvletEngineDownloads: async () => [],
    },
  });
  await view.settle(() => view.dialogOpen(), "welcome dialog");
  await act(async () => view.requestOnboardingDialog("runtime"));
  await view.settle(() => Boolean(view.body().querySelector('[data-testid="onboarding-runtime"]')), "runtime view");
  await view.click("Continue");
  await view.settle(() => Boolean(view.body().querySelector('[data-testid="first-model-sentence"]')), "first-model recommendation");
  return view;
}

test("first-run rank 24: at 16 GB the reopened engine page shows the first-model recommendation and no trio rows", async () => {
  await rm(settingsFile, { force: true });
  const view = await openEnginePage(16 * 1024 ** 3);
  try {
    await new Promise((resolve) => setTimeout(resolve, 50));
    await view.settle(() => true, "flush");
    assert.ok(view.body().querySelector('[data-testid="first-model-get"]'), "the fitted model is offered");
    assert.equal(view.body().querySelector('[data-testid="onboarding-advanced-trio"]'), null, "no Advanced disclosure");
    assert.equal(view.body().querySelectorAll('[data-testid^="onboarding-download-"]').length, 0, "no trio rows, disabled or not");
  } finally {
    await view.unmount();
  }
});

test("first-run rank 24: at 128 GB the Advanced disclosure lists three rows, each with a size and licence", async () => {
  await rm(settingsFile, { force: true });
  const view = await openEnginePage(128 * 1024 ** 3);
  try {
    await view.settle(() => view.body().querySelectorAll('[data-testid^="onboarding-trio-row-"]').length === 3, "three trio rows");
    const facts = [...view.body().querySelectorAll('[data-testid="onboarding-trio-facts"]')].map((entry) => entry.textContent ?? "");
    assert.equal(facts.length, 3);
    for (const line of facts) assert.match(line, /^about \d+(\.\d)? GB · Listed licence: \S/u);
    assert.ok(view.body().querySelector('[data-testid="first-model-card"]'), "the fitted card comes first");
  } finally {
    await view.unmount();
  }
});

test("hosts without local training bridge show no training note on the Welcome card", async () => {
  await rm(settingsFile, { force: true });
  const view = await mountOnboarding({ trainingAvailable: false });
  try {
    await view.settle(() => view.text().includes("Welcome to Orvlet") && view.dialogOpen(), "welcome dialog");
    assert.equal(view.body().querySelector('[data-testid="welcome-setup-profile"]'), null);
    assert.equal(view.body().querySelector('[data-testid="welcome-training-note"]'), null);
    assert.doesNotMatch(view.text(), /Training tools can be added later/u);
  } finally {
    await view.unmount();
  }
});

test("FirstModelStep omits Get it and promotes cloud setup when Orvlet Engine is unavailable in this shell", async () => {
  await rm(settingsFile, { force: true });
  const view = await mountOnboarding({
    providerSettingsOverrides: {
      getLocalMachineMemory: async () => ({ totalBytes: 32 * 1024 ** 3, chipName: "Apple M4" }),
      getOrvletEngineState: async () => {
        throw new Error("The Orvlet Engine runs only in the Orvlet desktop app on this Mac.");
      },
    },
  });
  try {
    await view.settle(() => view.text().includes("Welcome to Orvlet") && view.dialogOpen(), "welcome dialog");
    await view.click("Get started");
    await view.settle(
      () => Boolean(view.body().querySelector('[data-testid="first-model-engine-unavailable"]')),
      "engine unavailable notice",
    );
    assert.equal(view.body().querySelector('[data-testid="first-model-get"]'), null, "Get it is never exposed when engine is absent");
    const cloudButton = view.body().querySelector<HTMLButtonElement>('[data-testid="first-model-cloud"]');
    assert.ok(cloudButton, "Use a cloud model is present");
    assert.ok(cloudButton.className.includes("bg-primary"), "Use a cloud model is promoted to primary");
  } finally {
    await view.unmount();
  }
});

test("first-run rank 15: a close question left open is cleared when the dialog closes another way", async () => {
  await rm(settingsFile, { force: true });
  const { clearPendingComposerModelHandoff } = await import("../src/lib/composerModelHandoff.js");
  clearPendingComposerModelHandoff();
  let downloadPhase: "downloading" | "completed" = "downloading";
  const record = () => ({
    id: "dl-reset-1",
    source: "huggingface",
    repository: "mlx-community/Qwen3-4B-4bit",
    revision: "main",
    format: "mlx",
    displayName: "Qwen3 4B",
    license: { spdx: "Apache-2.0", state: "permissive", summary: "Apache 2.0" },
    totalBytes: 2_400_000_000,
    destinationPath: "/tmp/models/Qwen3-4B-4bit",
    phase: downloadPhase,
    receivedBytes: downloadPhase === "completed" ? 2_400_000_000 : 600_000_000,
    reusedBytes: 0,
    createdAt: 1,
    updatedAt: 2,
    installedModelId: "orvlet/mlx-community--Qwen3-4B-4bit",
  });
  let providerView = {
    revision: 1,
    providerOrder: [] as string[],
    providerTemplates: [
      {
        templateId: "orvlet-engine",
        templateNameMap: { "en-US": "Orvlet Engine" },
        config: { api: { type: "openai-chat-completions", baseUrl: "http://127.0.0.1:0/v1" } },
      },
    ],
    providers: [] as Array<Record<string, unknown>>,
  };
  const view = await mountOnboarding({
    providerSettingsOverrides: {
      getLocalMachineMemory: async () => ({ totalBytes: 16 * 1024 ** 3, freeDiskBytes: 500 * 1000 ** 3 }),
      getOrvletEngineState: async () => ({ process: "stopped" as const, generation: 1 }),
      startOrvletEngineDownload: async () => record(),
      listOrvletEngineDownloads: async () => [record()],
      listOrvletEngineModels: async () =>
        downloadPhase === "completed"
          ? [
              {
                id: "orvlet/mlx-community--Qwen3-4B-4bit",
                name: "Qwen3-4B-4bit",
                source: "orvlet",
                format: "mlx",
                path: "/tmp/models/Qwen3-4B-4bit",
                sizeBytes: 2_400_000_000,
                kind: "chat",
                readiness: "ready",
                contextTokens: 32_768,
                capabilities: ["text", "tools"],
              },
            ]
          : [],
      getView: async () => providerView,
      createPersonalProvider: async () => {
        const providerId = "orvlet-engine-1";
        providerView = {
          ...providerView,
          revision: providerView.revision + 1,
          providers: [
            { providerId, templateId: "orvlet-engine", providerName: "Orvlet Engine", enabled: true, executable: true, personalConfig: {}, effectiveConfig: {}, issues: [], models: [] },
          ],
        };
        return { providerId, view: providerView };
      },
      savePersonalProviderOverlay: async () => providerView,
      addDiscoveredModels: async (_providerId: string, _runtime: string, models: Array<{ modelId: string }>) => {
        providerView = {
          ...providerView,
          revision: providerView.revision + 1,
          providers: providerView.providers.map((p) => ({ ...p, models: models.map((m) => ({ modelId: m.modelId, enabled: true })) })),
        };
        return providerView;
      },
      addPersonalModel: async () => providerView,
      setPersonalModelEnabled: async () => providerView,
    },
  });
  try {
    const prefills = captureComposerPrefill(view);
    await startDownloadAndQueue(view, "Explain the build");
    await view.click("Close");
    await view.settle(() => Boolean(view.body().querySelector('[data-testid="first-model-close-confirm"]')), "close question");
    // The download finishes while the question shows: the queued message runs and the card closes the dialog.
    downloadPhase = "completed";
    await view.settle(() => !view.dialogOpen(), "the card closed the dialog after the queued message ran");
    assert.deepEqual(prefills.map((entry) => [entry.prompt, entry.submit]), [["Explain the build", true]]);
    await act(async () => view.requestOnboardingDialog("model"));
    await view.settle(
      () => view.dialogOpen() && Boolean(view.body().querySelector('[data-testid="first-model-card"]')),
      "first-model card reopened",
    );
    assert.equal(view.body().querySelector('[data-testid="first-model-close-confirm"]'), null, "no stale close question");
  } finally {
    clearPendingComposerModelHandoff();
    await view.unmount();
  }
});
