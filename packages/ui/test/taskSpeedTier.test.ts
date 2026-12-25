// Run with: pnpm --dir packages/ui exec tsx --test test/taskSpeedTier.test.ts
// specs/session-fast-mode.md: a new-task draft keeps the per-task fast-mode choice in its own scope.
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { JSDOM } from "jsdom";
import {
  persistV4ComposerDraft,
  readV4ComposerDraft,
} from "../src/v4/composer/composerDraftStore.js";
import { buildDraftCreateConfigPayload } from "../src/v4/composer/useDraftConfigControl.js";
import { supportedTaskServiceTierChoices } from "../src/settings/model-provider-section/ProviderRequestOptionsField.js";

function withLocalStorage<T>(run: () => T): T {
  const values = new Map<string, string>();
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  };
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { localStorage: storage },
  });
  try {
    return run();
  } finally {
    if (previous) Object.defineProperty(globalThis, "window", previous);
    else Reflect.deleteProperty(globalThis, "window");
  }
}

test("fast mode is restored only in the draft scope that selected it", () => {
  withLocalStorage(() => {
    assert.equal(
      persistV4ComposerDraft("/workspace", undefined, "__draft__", {
        text: "",
        fastMode: true,
      }),
      true,
    );
    assert.equal(
      persistV4ComposerDraft("/workspace", undefined, "session-alpha", {
        text: "follow up",
        fastMode: false,
      }),
      true,
    );

    assert.equal(readV4ComposerDraft("/workspace", undefined, "__draft__")?.fastMode, true);
    assert.equal(readV4ComposerDraft("/workspace", undefined, "session-alpha")?.fastMode, false);
    assert.equal(readV4ComposerDraft("/workspace", undefined, "session-beta"), null);
  });
});

test("an explicit task tier is restored only in the draft scope that selected it", () => {
  withLocalStorage(() => {
    assert.equal(
      persistV4ComposerDraft("/workspace", undefined, "__draft__", {
        text: "",
        serviceTierSelection: "flex",
      }),
      true,
    );
    assert.equal(
      readV4ComposerDraft("/workspace", undefined, "__draft__")?.serviceTierSelection,
      "flex",
    );
    assert.equal(readV4ComposerDraft("/workspace", undefined, "session-alpha"), null);
  });
});

test("a legacy draft with no fast-mode field is treated as off", () => {
  withLocalStorage(() => {
    const key = "orvlet-v4-composer-drafts:v1:%2Fworkspace";
    window.localStorage.setItem(
      key,
      JSON.stringify({ version: 1, scopes: { __draft__: { text: "old draft", updatedAt: 1 } } }),
    );

    const draft = readV4ComposerDraft("/workspace", undefined, "__draft__");
    assert.equal(draft?.fastMode, undefined);
    assert.equal(draft?.fastMode === true, false);
  });
});

test("new-task creation carries the draft fast-mode choice in its session config", () => {
  assert.deepEqual(buildDraftCreateConfigPayload({ mode: "build", fastMode: true }), {
    config: { mode: "build", fastMode: true },
  });
  assert.deepEqual(buildDraftCreateConfigPayload({ mode: "build", fastMode: false }), {
    config: { mode: "build", fastMode: false },
  });
  assert.deepEqual(
    buildDraftCreateConfigPayload({ mode: "build", fastMode: false, serviceTierSelection: "flex" }),
    { config: { mode: "build", fastMode: false, serviceTierSelection: "flex" } },
  );
});

test("the composer offers only request tiers supported by the selected provider endpoint", () => {
  // Tiers the endpoint cannot map stay listed but disabled, with the reason (specs/model-capability-lifecycle.md).
  const offered = (choices: ReturnType<typeof supportedTaskServiceTierChoices>) =>
    choices.filter((choice) => !choice.disabled).map(({ value }) => value);
  assert.deepEqual(offered(supportedTaskServiceTierChoices({ apiType: "openai-responses" })), ["inherit", "priority", "default", "flex"]);
  assert.deepEqual(offered(supportedTaskServiceTierChoices({ apiType: "anthropic-messages" })), ["inherit", "priority", "default"]);
  assert.deepEqual(
    offered(supportedTaskServiceTierChoices({ apiType: "openai-chat-completions", credentialSourceType: "google-adc" })),
    ["inherit"],
  );
});

test("the draft config exposed to the composer updates and persists its selected task tier", async () => {
  const dom = new JSDOM("<!doctype html><div id='root'></div>", { url: "http://localhost" });
  const names = ["window", "document", "navigator", "HTMLElement", "IS_REACT_ACT_ENVIRONMENT"];
  const prior = new Map(
    names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]),
  );
  for (const name of names) {
    Object.defineProperty(globalThis, name, {
      configurable: true,
      writable: true,
      value:
        name === "IS_REACT_ACT_ENVIRONMENT"
          ? true
          : (dom.window as unknown as Record<string, unknown>)[name],
    });
  }

  const [
    { createRoot },
    { ServiceProvider },
    { PlatformProvider },
    { TabStoreProvider },
    { useDraftConfigControl },
  ] = await Promise.all([
    import("react-dom/client"),
    import("../src/hooks/useServices.js"),
    import("../src/hooks/usePlatform.js"),
    import("../src/store/TabStoreProvider.js"),
    import("../src/v4/composer/useDraftConfigControl.js"),
  ]);
  const root = createRoot(dom.window.document.getElementById("root")!);
  const services = {
    settingService: {
      get: async () => ({}),
      update: async () => undefined,
    },
    broadcastService: {
      send: () => undefined,
      onMessage: () => () => undefined,
    },
    orvletSessionService: {
      readWorkspacePresentation: async () => ({
        workspace: { workspacePath: "/workspace", workspaceKey: "/workspace" },
        mode: "build",
        slashCommands: [],
      }),
    },
  } as never;
  function DraftProbe() {
    const draft = useDraftConfigControl({
      workspacePath: "/workspace",
      sessionId: null,
      modelSelectionService: null,
    });
    return createElement(
      "button",
      {
        type: "button",
        "data-testid": "draft-service-tier",
        onClick: () => draft.handleDraftSetTaskServiceTier("flex"),
      },
      draft.draftConfig.serviceTierSelection ?? "inherit",
    );
  }

  try {
    await act(async () =>
      root.render(
        createElement(
          ServiceProvider,
          { services },
          createElement(
            PlatformProvider,
            { platform: {} as never },
            createElement(TabStoreProvider, null, createElement(DraftProbe)),
          ),
        ),
      ),
    );
    const button = dom.window.document.querySelector<HTMLButtonElement>(
      '[data-testid="draft-service-tier"]',
    );
    assert.ok(button);
    assert.equal(button.textContent, "inherit");
    await act(async () => button.click());
    assert.equal(button.textContent, "flex");
    assert.equal(
      readV4ComposerDraft("/workspace", undefined, "__draft__")?.serviceTierSelection,
      "flex",
    );
    assert.equal(readV4ComposerDraft("/workspace", undefined, "__draft__")?.fastMode, false);
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const name of names) {
      const descriptor = prior.get(name);
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
});
