// Synthetic DOM: real composer and dialog, recording Host ports. No app, model or network.
import { testDom } from "./domGlobals.js";
import { registerHooks } from "node:module";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor, ModelSelectionView } from "@orvlet/services";
import type { IPlatformService } from "@orvlet/shared";
Object.assign(globalThis, { React });
registerHooks({ load(url, context, nextLoad) {
  if (/\.(png|jpe?g|gif|webp|svg|mp3|wav)(\?.*)?$/u.test(url)) return { format: "module", source: `export default ${JSON.stringify(url)};`, shortCircuit: true };
  return nextLoad(url, context);
} });

test("real draft composer freezes and sends twelve selections through the dialog while staying mounted", async () => {
  const { ConversationComposer } = await import("../src/v4/ConversationComposer.js");
  const { ServiceProvider } = await import("../src/hooks/useServices.js");
  const { PlatformProvider } = await import("../src/hooks/usePlatform.js");
  const { TabStoreProvider } = await import("../src/store/TabStoreProvider.js");
  const { TooltipProvider } = await import("../src/components/ui/tooltip.js");
  const { OrvletIntlProvider } = await import("../src/i18n/IntlProvider.js");
  const { useMultiModelSelectionStore: selections } = await import("../src/store/multiModelSelectionStore.js");
  const { useRemoteWorkspaceSessionStore: remotes } = await import("../src/store/remoteWorkspaceSessionStore.js");
  const { encodeCustomModelValue: encode } = await import("../src/lib/orvletCustomModelValue.js");
  const path = "/synthetic/row3141";
  const ids = Array.from({ length: 12 }, (_, i) => `model-${i}`);
  const view = { providers: [{ providerId: "fixture", config: {}, models: ids.map((modelId) => ({ modelId,
    config: { optionSpecs: { reasoningLevel: { values: ["default"] } } } })) }] } as unknown as ModelSelectionView;
  const calls: any[] = [];
  const services = {
    settingService: { get: async () => ({}), update: async () => ({}) },
    broadcastService: { send: async () => {}, onMessage: () => ({ dispose() {} }) },
    clientConfigService: { getSnapshot: async () => ({ pluginStoreOrder: null }) },
    orvletAgentService: {}, systemService: {}, credentialService: {}, skillsService: {},
    gitService: { getLocalBranches: async () => ({ branches: [{ name: "chosen" }] }), refresh: async () => ({ summary: { isRepository: true, branchName: "chosen" } }) },
    taskFanOutService: { startFanOut: async (request: any) => { calls.push(request); return { ...request, status: "started", entries: request.entries.map((e: any) => ({ ...e, status: "created", taskId: e.entryId })) }; } },
  } as unknown as IServiceAccessor;
  const container = testDom.window.document.createElement("div"); document.body.appendChild(container);
  const root = createRoot(container); let ordinaryCalls = 0;
  try {
    remotes.getState().registerBaseServices(services);
    await act(async () => root.render(<OrvletIntlProvider><PlatformProvider platform={{} as IPlatformService}><ServiceProvider services={services}><TabStoreProvider><TooltipProvider>
      <ConversationComposer snapshot={null} sessionId={null} draftMode workspacePath={path} composerDraft={{ text: "frozen composer prompt", updatedAt: 1 }}
        updateComposerContent={() => {}} replaceComposerDraft={() => {}} autoFocusEnabled={false} submissionReady
        modelSelectionView={view} createSubmissionFromComposer={() => ({ mode: "build", modelSelection: { providerId: "fixture", modelId: ids[0]!, options: { reasoningLevel: "default" } } })}
        attachmentPut={async () => { throw new Error("unexpected upload"); }} onStop={() => {}} onSelectModel={() => {}} onSelectThought={() => {}} onSwitchMode={() => {}}
        onSendText={async () => { ordinaryCalls++; return "blocked" as const; }} />
    </TooltipProvider></TabStoreProvider></ServiceProvider></PlatformProvider></OrvletIntlProvider>));
    await act(async () => selections.getState().setSelection(path, undefined, ids.map((id) => encode("fixture", id))));
    const button = container.querySelector<HTMLButtonElement>('[data-testid="v4-composer-send"]');
    assert.ok(button); assert.equal(button.disabled, false);
    await act(async () => button.click());
    for (let i = 0; i < 100 && !document.querySelector('[data-testid="task-fan-out-base-branch"]'); i++) await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    const base = document.querySelector<HTMLInputElement>('[data-testid="task-fan-out-base-branch"]'); assert.ok(base);
    await act(async () => { Object.getOwnPropertyDescriptor(testDom.window.HTMLInputElement.prototype, "value")!.set!.call(base, "chosen"); base.dispatchEvent(new testDom.window.Event("input", { bubbles: true })); });
    await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="task-fan-out-start"]')!.click());
    for (let i = 0; i < 100 && !calls.length; i++) await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    assert.equal(calls.length, 1); assert.equal(calls[0].entries.length, 12); assert.equal(calls[0].baseRef, "chosen");
    assert.equal(calls[0].prompt, "frozen composer prompt"); assert.equal(ordinaryCalls, 0);
    assert.ok(container.querySelector('[data-testid="v4-composer-send"]'));
  } finally { await act(async () => root.unmount()); container.remove(); selections.getState().clear(path); remotes.setState({ baseServices: null }); }
});
