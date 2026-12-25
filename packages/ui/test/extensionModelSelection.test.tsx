// specs/extensions-model-providers.md: extension models in the composer's model picker and the
// Allow switches in Settings → Extensions. Run:
// pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/extensionModelSelection.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
// The test runner compiles JSX with the classic runtime.
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { Event } from "@orvlet/rpc";
import { completeNewModelSelection } from "@orvlet/provider";
import type { ModelSelectionView } from "@orvlet/services";
import {
  ORVLET_AGENT_PROVIDER,
  type ModelSelection,
  type OrvletExtensionInfo,
  type OrvletExtensionsListResult,
} from "@orvlet/shared";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { TabStoreProvider } from "../src/store/TabStoreProvider.js";
import {
  allowedExtensionModelProviders,
  extensionModelProviderPresentation,
  withExtensionModelProviders,
} from "../src/lib/extensionModelSelection.js";
import { buildRegistryModelSelectGroups } from "../src/lib/modelSelectionGroups.js";
import { createComposerSubmissionConfig } from "../src/v4/composer/composerSubmissionConfig.js";
import { moaModelRefs } from "../src/v4/multiAgentSlashCommands.js";
import { advisorModelGroups } from "../src/v4/composer/V4ComposerAdvisorPicker.js";
import { useDraftConfigControl } from "../src/v4/composer/useDraftConfigControl.js";
import { ExtensionsSection } from "../src/settings/ExtensionsSection.js";
import {
  describeExtensionModelProviderState,
  describeExtensionRegistrations,
  EXTENSION_MODEL_PROVIDER_CONSENT,
} from "../src/settings/extensionsModel.js";

const ECHO_PROVIDER_ID = "ext:user:echo:echo";

function hostView(selection: ModelSelection | null = null): ModelSelectionView {
  const provider = {
    providerId: "local",
    providerName: "Local",
    config: { api: { type: "openai-chat-completions", baseUrl: "http://127.0.0.1:1234/v1" } },
    models: [
      {
        modelId: "model-a",
        config: {
          enabled: true,
          properties: { contextWindow: 8192, inputFormat: { supportsImage: false } },
          optionSpecs: { reasoningLevel: { values: ["low", "high"], map: "{}" }, maxOutputTokens: { max: 1024, map: "{}" } },
        },
      },
    ],
  };
  const known = selection?.providerId === "local" && selection.modelId === "model-a";
  return {
    revision: 3,
    providers: [provider],
    preferredSelection: { providerId: "local", modelId: "model-a", options: { reasoningLevel: "high" } },
    ...(selection
      ? known
        ? { effectiveSelection: selection }
        : { effectiveSelection: null, selectionIssue: "provider-not-found" as const }
      : {}),
  } as unknown as ModelSelectionView;
}

function extensionInfo(overrides: Partial<OrvletExtensionInfo> = {}): OrvletExtensionInfo {
  return {
    id: "user:echo",
    name: "echo",
    source: "user",
    path: "/home/me/.orvlet/extensions/echo.ts",
    status: "loaded",
    enabled: true,
    allowToolInterception: false,
    tools: [],
    commands: [],
    events: [],
    contextProviders: [],
    errors: [],
    modelProviders: [
      {
        id: "echo",
        providerId: ECHO_PROVIDER_ID,
        title: "Echo models",
        models: [{ id: "echo-1", title: "Echo 1", contextWindow: 32768, maxOutputTokens: 4096, tools: true, images: false }],
        allowed: true,
        changed: false,
      },
    ],
    ...overrides,
  };
}

function listOf(...extensions: OrvletExtensionInfo[]): OrvletExtensionsListResult {
  return { extensions, userDirectory: "/home/me/.orvlet/extensions", folderTrusted: true };
}

test("only allowed providers of loaded extensions are offered", () => {
  assert.deepEqual(allowedExtensionModelProviders(null), []);
  assert.deepEqual(allowedExtensionModelProviders(listOf(extensionInfo())).map((provider) => provider.providerId), [ECHO_PROVIDER_ID]);
  const notAllowed = extensionInfo({ modelProviders: [{ ...extensionInfo().modelProviders![0]!, allowed: false, changed: true }] });
  assert.deepEqual(allowedExtensionModelProviders(listOf(notAllowed)), []);
  assert.deepEqual(allowedExtensionModelProviders(listOf(extensionInfo({ status: "off" }))), []);
  // A provider id that does not belong to the extension is never offered.
  const foreign = extensionInfo({ modelProviders: [{ ...extensionInfo().modelProviders![0]!, providerId: "ext:user:other:echo" }] });
  assert.deepEqual(allowedExtensionModelProviders(listOf(foreign)), []);
  // Older hosts without model providers list nothing.
  assert.deepEqual(allowedExtensionModelProviders(listOf(extensionInfo({ modelProviders: undefined }))), []);
});

test("the composer view gains the allowed providers after the Host's, with the extension badge", () => {
  const providers = allowedExtensionModelProviders(listOf(extensionInfo()));
  const base = hostView();
  assert.equal(withExtensionModelProviders(base, [], null), base, "no providers: the Host's view as is");
  const view = withExtensionModelProviders(base, providers, null);
  assert.deepEqual(view.providers.map((provider) => provider.providerId), ["local", ECHO_PROVIDER_ID]);
  assert.equal(view.revision, 3);
  assert.deepEqual(view.preferredSelection, base.preferredSelection, "the default model stays the Host's");
  assert.equal(extensionModelProviderPresentation(view.providers[0]!), undefined);
  assert.equal(extensionModelProviderPresentation(view.providers[1]!)?.badge, "From extension user:echo");

  const groups = buildRegistryModelSelectGroups(ORVLET_AGENT_PROVIDER, view);
  assert.deepEqual(
    groups.map((group) => [group.label, group.labelBadge ?? null, group.items.map((item) => item.name)]),
    [
      ["Local", null, ["model-a"]],
      ["Echo models", "From extension user:echo", ["Echo 1"]],
    ],
  );
  assert.equal(groups[1]!.items[0]!.title, "echo-1 · From extension user:echo");

  // Choosing an extension model completes its single reasoning level, and the submission accepts it.
  const chosen = completeNewModelSelection(view, { providerId: ECHO_PROVIDER_ID, modelId: "echo-1" });
  assert.deepEqual(chosen, { providerId: ECHO_PROVIDER_ID, modelId: "echo-1", options: { reasoningLevel: "default" } });
  const submission = createComposerSubmissionConfig({ mode: "build", modelSelection: chosen! }, view);
  assert.deepEqual(submission?.modelSelection, chosen);
  assert.equal(createComposerSubmissionConfig({ mode: "build", modelSelection: chosen! }, base), null, "the Host alone does not know it");
  // Mixtures of agents, reviews, the advisor and task routing never name an extension model.
  assert.deepEqual(moaModelRefs(view), [{ providerId: "local", modelId: "model-a" }]);
  assert.deepEqual(advisorModelGroups(view).map((group) => group.providerId), ["local"]);
});

test("an extension selection is effective only while its model is offered", () => {
  const providers = allowedExtensionModelProviders(listOf(extensionInfo()));
  const selection = { providerId: ECHO_PROVIDER_ID, modelId: "echo-1", options: { reasoningLevel: "default" } };
  const offered = withExtensionModelProviders(hostView(selection), providers, selection);
  assert.deepEqual(offered.effectiveSelection, selection);
  assert.equal(offered.selectionIssue, undefined);
  const unknownModel = { providerId: ECHO_PROVIDER_ID, modelId: "gone" };
  const missing = withExtensionModelProviders(hostView(unknownModel), providers, unknownModel);
  assert.equal(missing.effectiveSelection, null);
  assert.equal(missing.selectionIssue, "provider-not-found");
  const revoked = withExtensionModelProviders(hostView(selection), [], selection);
  assert.equal(revoked.effectiveSelection, null, "a provider that is no longer allowed is not selected");
  const local = { providerId: "local", modelId: "model-a", options: { reasoningLevel: "low" } };
  assert.deepEqual(withExtensionModelProviders(hostView(local), providers, local).effectiveSelection, local);
});

test("Settings presentation names the model providers, what they receive and their state", () => {
  const info = extensionInfo();
  assert.equal(describeExtensionRegistrations(info), "Model providers: Echo models");
  const provider = info.modelProviders![0]!;
  assert.match(describeExtensionModelProviderState(provider), /^Allowed\./u);
  assert.equal(describeExtensionModelProviderState({ ...provider, allowed: false, changed: true }), "Changed since you allowed it.");
  assert.equal(describeExtensionModelProviderState({ ...provider, allowed: false }), "Off.");
  assert.match(EXTENSION_MODEL_PROVIDER_CONSENT, /tool results and file contents\. The privacy filter does not apply\.$/u);
});

const flush = async () => {
  for (let index = 0; index < 5; index += 1) {
    await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
  }
};

function fakeServices(initial: OrvletExtensionsListResult) {
  let list = initial;
  const updates: unknown[] = [];
  const listCalls: unknown[] = [];
  const services = {
    settingService: { get: async () => ({}), update: async () => undefined },
    broadcastService: { send: () => undefined, onMessage: () => () => undefined },
    orvletSessionService: {
      closeSession: async () => undefined,
      readWorkspacePresentation: async () => ({ mode: "build", slashCommands: [] }),
    },
    orvletAgentService: {
      listExtensions: async (params: unknown) => {
        listCalls.push(params);
        return list;
      },
      updateExtension: async (params: { modelProviderGrant?: { id: string; allowed: boolean } }) => {
        updates.push(params);
        if (params.modelProviderGrant) {
          list = listOf(
            extensionInfo({
              modelProviders: [{ ...extensionInfo().modelProviders![0]!, allowed: params.modelProviderGrant.allowed }],
            }),
          );
        }
        return { ok: true as const };
      },
    },
  } as never;
  return { services, updates, listCalls };
}

test("the composer's draft control offers the allowed extension model and submits it", async () => {
  testDom.window.localStorage.clear();
  const fake = fakeServices(listOf(extensionInfo()));
  const modelSelectionService = {
    onDidChange: Event.None,
    getView: async (input?: { selection: ModelSelection | null }) => hostView(input?.selection ?? null),
    getRoleDefaults: async () => ({}),
    setRoleDefault: async () => ({}),
  } as never;
  let control: ReturnType<typeof useDraftConfigControl> | undefined;
  function Probe({ startupAllowed }: { startupAllowed: boolean }) {
    control = useDraftConfigControl({
      workspacePath: "/extension-model-test",
      sessionId: null,
      modelSelectionService,
      agentStartupAllowed: startupAllowed,
    });
    return <output>{control.draftConfig.model}</output>;
  }
  const element = testDom.window.document.createElement("div");
  testDom.window.document.body.append(element);
  const root = createRoot(element);
  const render = (startupAllowed: boolean) =>
    act(async () =>
      root.render(
        <ServiceProvider services={fake.services}>
          <PlatformProvider platform={{} as never}>
            <TabStoreProvider>
              <Probe startupAllowed={startupAllowed} />
            </TabStoreProvider>
          </PlatformProvider>
        </ServiceProvider>,
      ),
    );
  try {
    await render(false);
    await flush();
    assert.equal(fake.listCalls.length, 0, "nothing is read before the agent may start");
    await render(true);
    await flush();
    assert.ok(fake.listCalls.length >= 1, "the providers were read through extensions/list");
    const readyView = () => {
      const state = control!.modelSelectionRead.state;
      assert.equal(state.status, "ready");
      return (state as { view: ModelSelectionView }).view;
    };
    assert.deepEqual(readyView().providers.map((provider) => provider.providerId), ["local", ECHO_PROVIDER_ID]);
    const before = readyView();
    await render(true);
    assert.equal(readyView(), before, "the composer view keeps its identity across renders");
    assert.equal(fake.listCalls.length, 1, "re-rendering does not read the providers again");
    await act(async () => control!.handleDraftSelectModel(ECHO_PROVIDER_ID, "echo-1"));
    await flush();
    const expected = { providerId: ECHO_PROVIDER_ID, modelId: "echo-1", options: { reasoningLevel: "default" } };
    assert.deepEqual(control!.draftConfig.modelSelection, expected);
    assert.equal(element.textContent, "echo-1");
    assert.deepEqual(createComposerSubmissionConfig(control!.draftConfig, readyView())?.modelSelection, expected);
  } finally {
    await act(async () => root.unmount());
    element.remove();
  }
});

test("Settings → Extensions shows the provider with what it receives and an Allow switch", async () => {
  const fake = fakeServices(
    listOf(extensionInfo({ modelProviders: [{ ...extensionInfo().modelProviders![0]!, allowed: false, changed: true }] })),
  );
  const element = testDom.window.document.createElement("div");
  testDom.window.document.body.append(element);
  const root = createRoot(element);
  let changeEvents = 0;
  const onChange = () => {
    changeEvents += 1;
  };
  testDom.window.addEventListener("orvlet:extension-model-providers-changed", onChange);
  try {
    await act(async () =>
      root.render(
        <ServiceProvider services={fake.services}>
          <TabStoreProvider>
            <ExtensionsSection workspacePath="/extension-model-test" />
          </TabStoreProvider>
        </ServiceProvider>,
      ),
    );
    await flush();
    const row = element.querySelector('[data-testid="settings-extension-model-provider-user:echo-echo"]');
    assert.ok(row, "the model provider row is shown");
    assert.match(row.textContent ?? "", /Model provider: Echo models/u);
    assert.match(row.textContent ?? "", /Models: Echo 1/u);
    assert.ok((row.textContent ?? "").includes(EXTENSION_MODEL_PROVIDER_CONSENT));
    assert.match(row.textContent ?? "", /Changed since you allowed it/u);
    const allow = element.querySelector<HTMLButtonElement>(
      '[data-testid="settings-extension-model-provider-allow-user:echo-echo"]',
    );
    assert.ok(allow);
    assert.equal(allow.getAttribute("aria-checked"), "false");
    await act(async () => {
      allow.click();
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    await flush();
    assert.deepEqual(
      (fake.updates[0] as { id: string; modelProviderGrant: unknown }).modelProviderGrant,
      { id: "echo", allowed: true },
    );
    assert.equal((fake.updates[0] as { id: string }).id, "user:echo");
    assert.equal(
      element.querySelector('[data-testid="settings-extension-model-provider-state-user:echo-echo"]')?.textContent,
      "Allowed. New tasks offer its models in the model picker.",
    );
    assert.equal(changeEvents, 1, "model pickers are told to read the providers again");
  } finally {
    testDom.window.removeEventListener("orvlet:extension-model-providers-changed", onChange);
    await act(async () => root.unmount());
    element.remove();
  }
});
