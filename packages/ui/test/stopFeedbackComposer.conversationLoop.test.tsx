// The composer's Stop button shows "Stopping…" (specs/stop.md, "Feedback"). Synthetic DOM, real composer.
// Run: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/stopFeedbackComposer.conversationLoop.test.tsx
import { testDom } from "./domGlobals.js";
import { registerHooks } from "node:module";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import type { IPlatformService } from "@orvlet/shared";
import type { ConversationSnapshot } from "@orvlet/shared/orvlet-protocol-v4";
Object.assign(globalThis, { React });
registerHooks({ load(url, context, nextLoad) {
  if (/\.(png|jpe?g|gif|webp|svg|mp3|wav)(\?.*)?$/u.test(url)) return { format: "module", source: `export default ${JSON.stringify(url)};`, shortCircuit: true };
  return nextLoad(url, context);
} });

function runningSnapshot(stopState: "stoppable" | "stopping", canStop = true): ConversationSnapshot {
  return {
    protocolVersion: 1, sessionId: "sess-stop", logEpoch: "e", seq: 1, revision: 1,
    control: { phase: canStop ? "running" : "idle", sessionEnded: false, canStop, stopState: canStop ? stopState : "idle",
      stopTargetKind: "primaryTurn", activeWorks: [], lastError: null, apiRetry: null },
    availability: { fork: { allowed: true }, compact: { allowed: true }, switchModelConfig: { allowed: true } },
    inputRouting: { canSend: true, primaryAction: "send", primaryDelivery: "queue", canGuide: false, canQueue: true, canSteer: false, blockingReason: null },
    queue: { items: [], autoDrain: true },
    pendingInteractions: [],
    config: { mode: "build" },
    usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, contextWindow: null },
    meta: { title: "Stop", createdAt: 1, updatedAt: 1 },
    rows: { window: [], firstRowId: 0, lastRowId: 0, totalCount: 0, hasOlder: false, hasNewer: false },
  } as unknown as ConversationSnapshot;
}

test("Stop shows Stopping… while requested or while the projection says stopping, and Stop otherwise", async () => {
  const { ConversationComposer } = await import("../src/v4/ConversationComposer.js");
  const { ServiceProvider } = await import("../src/hooks/useServices.js");
  const { PlatformProvider } = await import("../src/hooks/usePlatform.js");
  const { TabStoreProvider } = await import("../src/store/TabStoreProvider.js");
  const { TooltipProvider } = await import("../src/components/ui/tooltip.js");
  const { OrvletIntlProvider } = await import("../src/i18n/IntlProvider.js");
  const services = {
    settingService: { get: async () => ({}), update: async () => ({}) },
    broadcastService: { send: async () => {}, onMessage: () => ({ dispose() {} }) },
    clientConfigService: { getSnapshot: async () => ({ pluginStoreOrder: null }) },
    orvletAgentService: {}, systemService: {}, credentialService: {}, skillsService: {}, gitService: {},
  } as unknown as IServiceAccessor;
  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.appendChild(container);
  const root = createRoot(container);
  let stops = 0;
  const render = (snapshot: ConversationSnapshot, stopRequested: boolean) =>
    act(async () => root.render(<OrvletIntlProvider><PlatformProvider platform={{} as IPlatformService}><ServiceProvider services={services}><TabStoreProvider><TooltipProvider>
      <ConversationComposer snapshot={snapshot} sessionId="sess-stop" workspacePath="/synthetic/stop" composerDraft={{ text: "", updatedAt: 1 }}
        updateComposerContent={() => {}} replaceComposerDraft={() => {}} autoFocusEnabled={false} submissionReady
        createSubmissionFromComposer={() => ({ mode: "build" })} attachmentPut={async () => { throw new Error("unexpected"); }}
        onStop={() => { stops += 1; }} stopRequested={stopRequested} onSelectModel={() => {}} onSelectThought={() => {}} onSwitchMode={() => {}}
        onSendText={async () => undefined} />
    </TooltipProvider></TabStoreProvider></ServiceProvider></PlatformProvider></OrvletIntlProvider>));
  try {
    await render(runningSnapshot("stoppable"), false);
    const stop = () => container.querySelector<HTMLButtonElement>('[data-testid="v4-stop"]');
    assert.ok(stop());
    assert.equal(stop()!.dataset.stopping, "false");
    await act(async () => stop()!.click());
    assert.equal(stops, 1);
    await render(runningSnapshot("stoppable"), true);
    assert.equal(stop()!.dataset.stopping, "true");
    assert.match(stop()!.textContent ?? "", /Stopping…/u);
    await render(runningSnapshot("stopping"), false);
    assert.equal(stop()!.dataset.stopping, "true", "the projection's stop state is shown too");
    await render(runningSnapshot("stoppable", false), true);
    assert.equal(stop(), null, "no Stop control once the run is not stoppable");
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
