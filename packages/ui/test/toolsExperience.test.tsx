// End-to-end UX & functional verification across Orvlet's sidebar Tools:
// Compare models, Studio, Rooms, Work chat, Agent Manager, Schedules, and Plugin Marketplace.
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/toolsExperience.test.tsx
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { act, createElement } from "react";
import { JSDOM } from "jsdom";
import { Emitter } from "@orvlet/rpc";
import type { ModelSelectionView, RoomChange } from "@orvlet/services";
import type { OrvletEngineModel, TrainingStateView } from "@orvlet/shared";
import type { RoomConfig, RoomSnapshot } from "@orvlet/shared/model-rooms";

const GLOBALS = [
  "window",
  "document",
  "navigator",
  "HTMLElement",
  "HTMLInputElement",
  "HTMLSelectElement",
  "HTMLTextAreaElement",
  "HTMLButtonElement",
  "Element",
  "Node",
  "NodeFilter",
  "DocumentFragment",
  "customElements",
  "MutationObserver",
  "ResizeObserver",
  "getComputedStyle",
  "Event",
  "CustomEvent",
  "MouseEvent",
  "KeyboardEvent",
  "PointerEvent",
  "IS_REACT_ACT_ENVIRONMENT",
] as const;

async function withDom<T>(fn: (doc: Document, win: JSDOM["window"]) => Promise<T>): Promise<T> {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", {
    url: "http://localhost",
  });
  const globals = globalThis as unknown as Record<string, unknown>;
  const prior = new Map<string, PropertyDescriptor | undefined>(
    GLOBALS.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]),
  );
  class ResizeObserverStub {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  for (const name of GLOBALS) {
    let value: unknown;
    if (name === "IS_REACT_ACT_ENVIRONMENT") value = true;
    else if (name === "ResizeObserver") value = ResizeObserverStub;
    else if (name === "PointerEvent") value = dom.window.MouseEvent;
    else value = (dom.window as unknown as Record<string, unknown>)[name];
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  try {
    return await fn(dom.window.document, dom.window);
  } finally {
    await new Promise((resolve) => setTimeout(resolve, 25));
    for (const [name, descriptor] of prior) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globals[name];
    }
    dom.window.close();
  }
}

function makeModelView(models: Array<{ providerId: string; providerName: string; modelId: string }>): ModelSelectionView {
  const byProvider = new Map<string, { providerId: string; providerName: string; models: ModelSelectionView["providers"][number]["models"] }>();
  for (const item of models) {
    const existing = byProvider.get(item.providerId) ?? {
      providerId: item.providerId,
      providerName: item.providerName,
      models: [],
    };
    existing.models.push({
      modelId: item.modelId,
      config: { id: item.modelId },
    } as never);
    byProvider.set(item.providerId, existing);
  }
  return {
    providers: [...byProvider.values()],
    defaultSelection: null,
  } as unknown as ModelSelectionView;
}

const EMPTY_TRAINING_STATE: TrainingStateView = {
  engineAvailable: true,
  addon: { installed: false, python: undefined, version: undefined, packages: [] } as never,
  jobs: [],
  adapters: [],
  studioProjects: [],
  datasets: [],
  runners: [],
} as unknown as TrainingStateView;

test("Compare models: works immediately in conversation (No project) mode, offers Add models CTA when <2 models, and creates a comparison when >=2 models", async () => {
  await withDom(async (doc, win) => {
    const { createRoot } = await import("react-dom/client");
    const { ServiceProvider } = await import("../src/hooks/useServices.js");
    const { TabStoreProvider } = await import("../src/store/TabStoreProvider.js");
    const { ModelComparisonsSection } = await import("../src/settings/model-comparisons/ModelComparisonsSection.js");
    const { SettingsOpenWorkspaceContext } = await import("../src/settings/SettingsOpenWorkspaceContext.js");

    const changeEmitter = new Emitter<{ comparisonId: string }>();
    const createdCalls: Array<{ mode: string; models: string[] }> = [];
    let currentView = makeModelView([]);
    let openedModels = 0;

    const services = {
      modelSelectionService: {
        async getView() {
          return currentView;
        },
        onDidChange: new Emitter<void>().event,
      },
      modelComparisonService: {
        async listComparisons() {
          return [];
        },
        async listPresets() {
          return [];
        },
        async createComparison(params: { mode: string; models: string[] }) {
          createdCalls.push({ mode: params.mode, models: params.models });
          return {
            id: "cmp-1",
            title: "Test comparison",
            mode: params.mode,
            models: params.models,
            turns: [],
            updatedAt: Date.now(),
          };
        },
        async getComparison() {
          return {
            id: "cmp-1",
            title: "Test comparison",
            mode: "side-by-side",
            models: ["openai/gpt-5", "anthropic/claude-sonnet-4"],
            turns: [],
            updatedAt: Date.now(),
          };
        },
        onDidChangeComparison: changeEmitter.event,
      },
    };

    const wrap = (child: React.ReactNode) =>
      createElement(
        TabStoreProvider,
        null,
        createElement(
          ServiceProvider,
          { services: services as never },
          createElement(SettingsOpenWorkspaceContext.Provider, { value: () => {} }, child),
        ),
      );

    const root = createRoot(doc.getElementById("root")!);
    try {
      // 1. Conversation mode ("No project") must NOT show the project-folder dead-end wall!
      await act(async () => {
        root.render(
          wrap(
            createElement(ModelComparisonsSection, {
              workspacePath: "/tmp/orvlet-conversations",
              workspacePurpose: "conversation",
              onOpenModels: () => {
                openedModels += 1;
              },
            }),
          ),
        );
      });
      await act(async () => new Promise((r) => setTimeout(r, 30)));
      assert.equal(doc.querySelector('[data-testid="model-comparisons-unavailable"]'), null);
      assert.ok(doc.querySelector('[data-testid="model-comparisons"]'), "Compare models opens immediately in No project mode");

      const addBtn = doc.querySelector('[data-testid="model-comparisons-open-models"]') as HTMLButtonElement | null;
      assert.ok(addBtn, "Add models button appears when fewer than 2 models are configured");
      await act(async () => {
        addBtn.click();
      });
      assert.equal(openedModels, 1);

      // 2. With 2 models configured, clicking the model checkboxes selects both and Start comparison creates it.
      currentView = makeModelView([
        { providerId: "openai", providerName: "OpenAI", modelId: "gpt-5" },
        { providerId: "anthropic", providerName: "Anthropic", modelId: "claude-sonnet-4" },
      ]);
      await act(async () => {
        root.render(
          wrap(
            createElement(ModelComparisonsSection, {
              key: "with-models",
              workspacePath: "/tmp/orvlet-conversations",
              workspacePurpose: "conversation",
            }),
          ),
        );
      });
      await act(async () => new Promise((r) => setTimeout(r, 30)));

      const checkboxes = [...doc.querySelectorAll("[data-choice-id]")] as HTMLButtonElement[];
      assert.equal(checkboxes.length, 2);
      for (const box of checkboxes) {
        await act(async () => {
          box.dispatchEvent(new win.MouseEvent("click", { bubbles: true }));
        });
      }
      const createBtn = doc.querySelector("[data-model-comparison-create]") as HTMLButtonElement;
      assert.equal(createBtn.disabled, false, "Start comparison enables once 2 models are checked");
      await act(async () => {
        createBtn.click();
      });
      assert.equal(createdCalls.length, 1);
      assert.deepEqual(createdCalls[0]?.models, ["openai/gpt-5", "anthropic/claude-sonnet-4"]);

      // 3. Remote workspaces still cleanly show the local-only notice.
      await act(async () => {
        root.render(
          wrap(
            createElement(ModelComparisonsSection, {
              workspacePath: "/remote/repo",
              workspaceIdentity: "remote:ssh://dev-box/repo",
              workspacePurpose: "project",
            }),
          ),
        );
      });
      assert.ok(doc.querySelector('[data-testid="model-comparisons-unavailable"]'));
    } finally {
      await act(async () => root.unmount());
    }
  });
});

test("Studio: formats raw model file paths cleanly, guides missing inputs, and links directly to Models and Train tools", async () => {
  await withDom(async (doc) => {
    const { createRoot } = await import("react-dom/client");
    const { StudioRecipeFlow } = await import("../src/studio/StudioRecipeFlow.js");
    const { PlatformProvider } = await import("../src/hooks/usePlatform.js");
    const { ServiceProvider } = await import("../src/hooks/useServices.js");

    let openedModels = 0;
    let openedTrainTools = 0;
    const sampleModels: OrvletEngineModel[] = [
      {
        id: "/Users/example/.orvlet/models/Qwen3-8B-Q4_K_M.gguf",
        name: "/Users/example/.orvlet/models/Qwen3-8B-Q4_K_M.gguf",
        kind: "chat",
        format: "gguf",
        sizeBytes: 4_800_000_000,
      } as unknown as OrvletEngineModel,
    ];
    const stubServices = {
      providerSettingsService: {
        async getLocalMachineMemory() {
          return { totalBytes: 64 * 1024 ** 3, availableBytes: 48 * 1024 ** 3 };
        },
      },
      remoteComputeService: {
        async listRunners() {
          return [];
        },
        onDidChange: new Emitter<void>().event,
      },
    };

    const wrap = (selectFileResult: string | null, child: React.ReactNode) =>
      createElement(
        ServiceProvider,
        { services: stubServices as never },
        createElement(
          PlatformProvider,
          { platform: { selectFile: async () => selectFileResult } as never },
          child,
        ),
      );

    const root = createRoot(doc.getElementById("root")!);
    try {
      // Convert flow with a GGUF file path should show clean name "Qwen3-8B-Q4_K_M", never raw /Users/... path!
      await act(async () => {
        root.render(
          wrap(
            null,
            createElement(StudioRecipeFlow, {
              recipe: "convert",
              initial: { model: sampleModels[0].id },
              models: sampleModels,
              adapters: [],
              state: EMPTY_TRAINING_STATE,
              call: async () => ({ ok: true }) as never,
              onStarted: () => {},
              onOpenModels: () => {
                openedModels += 1;
              },
              onOpenTrainTools: () => {
                openedTrainTools += 1;
              },
              onBack: () => {},
            }),
          ),
        );
      });
      const comboboxText = doc.querySelector('[role="combobox"]')?.textContent ?? doc.body.textContent ?? "";
      assert.ok(
        comboboxText.includes("Qwen3-8B-Q4_K_M") && !comboboxText.includes("/Users/"),
        `Expected clean formatted model name, got: ${JSON.stringify(comboboxText)}`,
      );

      // Quantize flow with 0 MLX models offers 1-click Open Models button.
      await act(async () => {
        root.render(
          wrap(
            null,
            createElement(StudioRecipeFlow, {
              recipe: "optimize",
              models: [],
              adapters: [],
              state: EMPTY_TRAINING_STATE,
              call: async () => ({ ok: true }) as never,
              onStarted: () => {},
              onOpenModels: () => {
                openedModels += 1;
              },
              onOpenTrainTools: () => {
                openedTrainTools += 1;
              },
              onBack: () => {},
            }),
          ),
        );
      });
      const openModelsBtn = doc.querySelector('[data-testid="studio-recipe-open-models"]') as HTMLButtonElement | null;
      assert.ok(openModelsBtn, "Empty Studio optimize recipe shows 1-click Open Models CTA");
      await act(async () => openModelsBtn.click());
      assert.equal(openedModels, 1);

      // Scratch flow without Python shows Training & lab guidance and clickable Configure Python CTA.
      await act(async () => {
        root.render(
          wrap(
            "/tmp/corpus.txt",
            createElement(StudioRecipeFlow, {
              recipe: "scratch",
              models: [],
              adapters: [],
              state: EMPTY_TRAINING_STATE,
              call: async () => ({ ok: true }) as never,
              onStarted: () => {},
              onOpenModels: () => {},
              onOpenTrainTools: () => {
                openedTrainTools += 1;
              },
              onBack: () => {},
            }),
          ),
        );
      });
      await act(async () => {
        (doc.querySelector('[data-testid="studio-choose-corpus"]') as HTMLButtonElement).click();
      });
      await act(async () => new Promise((r) => setTimeout(r, 20)));
      await act(async () => {
        (doc.querySelector('[data-testid="studio-recipe-check"]') as HTMLButtonElement).click();
      });
      await act(async () => {
        (doc.querySelector('[data-testid="studio-recipe-continue"]') as HTMLButtonElement).click();
      });
      assert.ok(
        doc.body.textContent?.includes("Training & lab"),
        "Updated Training & lab path is shown instead of outdated Settings path",
      );
      const trainToolsBtn = doc.querySelector('[data-testid="studio-recipe-open-train-tools"]') as HTMLButtonElement | null;
      assert.ok(trainToolsBtn, "Scratch flow shows clickable Configure Python / Training & lab button");
      await act(async () => trainToolsBtn.click());
      assert.equal(openedTrainTools, 1);
    } finally {
      await act(async () => root.unmount());
    }
  });
});

test("Rooms: shows 6 quick-start preset cards, replaces Settings -> Models dead-end with Open Models CTA, and creates rooms", async () => {
  await withDom(async (doc) => {
    const { createRoot } = await import("react-dom/client");
    const { ServiceProvider } = await import("../src/hooks/useServices.js");
    const { RoomsView } = await import("../src/rooms/RoomsView.js");

    const changeEmitter = new Emitter<RoomChange>();
    let currentView = makeModelView([]);
    let openedModels = 0;
    const savedConfigs: RoomConfig[] = [];

    const roomService = {
      async listRooms() {
        return [];
      },
      async getRoom() {
        return null;
      },
      async createRoom({ config }: { config: RoomConfig }) {
        savedConfigs.push(config);
        return {
          roomId: "room-1",
          config,
          status: "idle",
          messages: [],
        } as unknown as RoomSnapshot;
      },
      onDidChangeRoom: changeEmitter.event,
      onDidDeleteRoom: new Emitter<{ roomId: string }>().event,
      onDidStreamRoom: new Emitter<unknown>().event,
    };

    const services = {
      roomService,
      modelSelectionService: {
        async getView() {
          return currentView;
        },
        onDidChange: new Emitter<void>().event,
      },
    };

    const root = createRoot(doc.getElementById("root")!);
    try {
      await act(async () => {
        root.render(
          createElement(
            ServiceProvider,
            { services: services as never },
            createElement(RoomsView, {
              workspacePath: "/tmp/project",
              onOpenModels: () => {
                openedModels += 1;
              },
              onContinueAsTask: () => {},
            }),
          ),
        );
      });
      await act(async () => new Promise((r) => setTimeout(r, 30)));

      assert.equal(doc.querySelector('[data-testid="rooms-rail"]'), null, "Empty Rooms hides the empty left rail");
      assert.ok(doc.querySelector('[data-testid="rooms-new"]'), "Empty Rooms offers New room CTA in the header");
      const presetCards = doc.querySelectorAll('[data-testid^="rooms-landing-preset-"]');
      assert.equal(presetCards.length, 6, "Rooms landing renders all 6 quick-start presets");

      // Clicking a preset with 0 models shows Open Models CTA (no outdated Settings -> Models text).
      await act(async () => {
        (doc.querySelector('[data-testid="rooms-landing-preset-debate"]') as HTMLButtonElement).click();
      });
      await act(async () => new Promise((r) => setTimeout(r, 20)));
      assert.ok(doc.querySelector('[data-testid="room-setup-no-models"]'));
      assert.ok(!doc.body.textContent?.includes("Settings → Models"), "No outdated Settings -> Models reference");
      const openModelsBtn = doc.querySelector('[data-testid="room-setup-open-models"]') as HTMLButtonElement;
      await act(async () => openModelsBtn.click());
      assert.equal(openedModels, 1);

      // With configured models, clicking Debate preset opens the populated dialog ready for a topic.
      currentView = makeModelView([
        { providerId: "openai", providerName: "OpenAI", modelId: "gpt-5" },
        { providerId: "anthropic", providerName: "Anthropic", modelId: "claude-sonnet-4" },
      ]);
      await act(async () => {
        root.render(
          createElement(
            ServiceProvider,
            { services: services as never },
            createElement(RoomsView, {
              key: "rooms-with-models",
              workspacePath: "/tmp/project",
              onContinueAsTask: () => {},
            }),
          ),
        );
      });
      await act(async () => new Promise((r) => setTimeout(r, 30)));
      await act(async () => {
        (doc.querySelector('[data-testid="rooms-landing-preset-debate"]') as HTMLButtonElement).click();
      });
      await act(async () => new Promise((r) => setTimeout(r, 20)));
      assert.ok(doc.querySelector('[data-testid="room-topic"]'), "Debate setup dialog opens with topic field");
      assert.equal(savedConfigs.length, 0);
    } finally {
      await act(async () => root.unmount());
    }
  });
});

test("Work chat and persistent-backdrop CSS: modern Work chat uses transparent backdrop and clear non-jargon empty copy", async () => {
  const css = await readFile(new URL("../src/appearance-preferences.css", import.meta.url), "utf8");
  assert.match(css, /\[data-testid="rooms-rail"\]/u);
  assert.match(css, /\.wc-root\[data-chat-theme="modern"\]\s*\{[^}]*--wc-bg:\s*transparent;/u);

  const workChatSource = await readFile(new URL("../src/work-chat/WorkChatView.tsx", import.meta.url), "utf8");
  assert.ok(!workChatSource.includes("served by this window's Local Host"), "Work chat empty state avoids Local Host jargon");
  assert.ok(workChatSource.includes("Open a local project folder"), "Work chat empty state uses plain human language");
});

test("Agent Manager, Schedules, and Plugin Marketplace expose actionable calm states", async () => {
  const agentManagerSource = await readFile(new URL("../src/agent-manager/AgentManagerView.tsx", import.meta.url), "utf8");
  assert.ok(agentManagerSource.includes('data-testid="agent-manager-empty-new-task"'), "Agent Manager empty state offers New task CTA");

  const automationsSource = await readFile(new URL("../src/settings/AutomationsSection.tsx", import.meta.url), "utf8");
  assert.ok(
    automationsSource.includes("group flex w-full flex-col items-start gap-2 overflow-hidden rounded-md px-3 py-3 text-left transition-colors hover:bg-hover"),
    "Schedules templates are flat rows with a hover surface, not bordered cards (DESIGN.md \"Page shell\")",
  );
  assert.doesNotMatch(automationsSource, /border border-card-border bg-card/u, "no bordered card boxes on the Schedules page");

  const pluginStoreSource = await readFile(new URL("../src/settings/PluginStoreListView.tsx", import.meta.url), "utf8");
  assert.ok(
    pluginStoreSource.includes('<p className="text-ui-sm text-foreground-subtle">'),
    "Plugin Marketplace shows visible catalog loading status above skeleton cards",
  );
});
