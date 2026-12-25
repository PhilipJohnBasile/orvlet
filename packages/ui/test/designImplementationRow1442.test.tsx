import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { mkdtemp, realpath, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerHooks } from "node:module";
import type { IServiceAccessor } from "@orvlet/services";
import type { IPlatformService } from "@orvlet/shared";
import { assertDesignImplementationDispatchScope } from "@orvlet/shared/design-canvas";
import { pendingCommandRegistry } from "../src/v4/pendingCommandRegistry.js";
import type {
  DesignImplementationScope,
  DesignImplementationSelection,
} from "@orvlet/shared/design-canvas";
import { createArtifactStore } from "../../services/src/artifacts/artifactStore.js";
import { withDesignDocuments } from "../../services/src/artifacts/designDocuments.js";
import { createFileService } from "../../services/src/file/fileService.js";
import { ArtifactMountStore } from "../../desktop/src/main/artifacts/artifactMountStore.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { TabStoreProvider } from "../src/store/TabStoreProvider.js";
import { useDesignImplementation } from "../src/design-canvas/useDesignImplementation.js";
import { DesignCanvasView } from "../src/design-canvas/DesignCanvasView.js";
import { DesignImplementationChip } from "../src/v4/composer/DesignImplementationChip.js";
import {
  useDesignImplementationSelection,
  DESIGN_IMPLEMENTATION_CHOOSE_EVENT,
} from "../src/v4/composer/useDesignImplementationSelection.js";
import type { ArtifactSidePaneTab } from "../src/artifacts/artifactSidePaneTab.js";
import { TooltipProvider } from "../src/components/ui/tooltip.js";
import { ConversationProjectionStore } from "../src/v4/conversationProjectionStore.js";
import { ConversationTopicPublisher } from "../../../apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol-v4/conversation-topic-publisher.js";
import { sendExternalAgentText } from "../src/v4/externalAgentSend.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";

Object.assign(globalThis, { React });
// Match the bundler's static image URL imports; this supplies no renderer/model/native behavior.
registerHooks({
  load(url, context, nextLoad) {
    if (/\.(png|jpe?g|gif|webp|svg|mp3|wav)(\?.*)?$/u.test(url)) {
      return {
        format: "module",
        source: `export default ${JSON.stringify(url)};`,
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});

async function fixture(t: test.TestContext) {
  const project = await realpath(await mkdtemp(join(tmpdir(), "orvlet-mounted-design-")));
  t.after(() => rm(project, { recursive: true, force: true }));
  const artifactService = withDesignDocuments(
    createArtifactStore({ rootDir: join(project, "store") }),
    async ({ taskId, workspacePath }) => taskId === "task" && workspacePath === project,
  );
  const alternatives = [];
  for (const name of ["A", "B"]) {
    const path = join(project, `alternative-${name}.html`);
    await writeFile(path, `<!doctype html><h1>Alternative ${name}</h1>`);
    alternatives.push((await artifactService.captureVersion({ taskId: "task", path })).artifact);
  }
  const decisionPath = join(project, "decision.md");
  await writeFile(decisionPath, "# Decision\nChoose B for clearer navigation.");
  const decision = (await artifactService.captureVersion({ taskId: "task", path: decisionPath }))
    .artifact;
  const mounts = new ArtifactMountStore(join(project, "mounts"));
  const platform = {
    artifacts: {
      mount: (request: Parameters<ArtifactMountStore["mount"]>[0]) => mounts.mount(request),
      captureThumbnail: async () => ({}),
    },
  } as unknown as IPlatformService;
  const services = {
    artifactService,
    fileService: createFileService(),
  } as unknown as IServiceAccessor;
  const tab = {
    id: "canvas",
    type: "artifact",
    workspaceKey: project,
    workspacePath: project,
    taskId: "task",
    target: { kind: "design-canvas", title: "Design canvas" },
  } as ArtifactSidePaneTab;
  const selection = await artifactService.prepareDesignImplementation!({
    taskId: "task",
    workspacePath: project,
    artifactId: alternatives[1]!.artifactId,
    versionHash: alternatives[1]!.latestVersionHash,
    device: "phone",
    decisionArtifactId: decision.artifactId,
    decisionVersionHash: decision.latestVersionHash,
  });
  return { project, services, platform, tab, selection, alternatives, decision };
}

test("mounted canvas chooses exact alternative B, attaches without sending, and removal clears", async (t) => {
  const f = await fixture(t);
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  t.after(async () => {
    await act(async () => root.unmount());
    container.remove();
  });
  let pending: DesignImplementationSelection | null = null;
  function ComposerContext() {
    const context = useDesignImplementationSelection(
      { taskId: "task", workspacePath: f.project },
      true,
      f.services,
    );
    pending = context.selection;
    return context.selection ? (
      <DesignImplementationChip selection={context.selection} onRemove={() => context.remove()} />
    ) : null;
  }
  await act(async () =>
    root.render(
      <PlatformProvider platform={f.platform}>
        <ServiceProvider services={f.services}>
          <TabStoreProvider>
            <DesignCanvasView tab={f.tab} isVisible />
            <ComposerContext />
          </TabStoreProvider>
        </ServiceProvider>
      </PlatformProvider>,
    ),
  );
  for (let i = 0; i < 100 && container.querySelectorAll("webview").length < 2; i++) {
    await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
  }
  assert.equal(container.querySelectorAll("[data-testid=design-prototype]").length, 2);
  assert.equal(
    container.querySelectorAll("webview").length,
    2,
    "production frames mount immutable saved bytes; Chromium is unrun",
  );
  assert.equal(pending, null);
  const chooseRadix = async (trigger: HTMLElement, label: string) => {
    testDom.window.HTMLElement.prototype.scrollIntoView = () => {};
    await act(async () =>
      trigger.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })),
    );
    const option = [...testDom.window.document.querySelectorAll<HTMLElement>('[role="option"]')].find(
      (candidate) => candidate.textContent?.trim() === label,
    );
    assert.ok(option, `option ${label} is offered`);
    await act(async () => option.dispatchEvent(new testDom.window.MouseEvent("click", { bubbles: true })));
  };
  await chooseRadix(
    container.querySelector("[data-testid=design-decision-document]") as HTMLElement,
    f.decision.title,
  );
  await chooseRadix(container.querySelector("[data-testid=design-device]") as HTMLElement, "Phone");
  const buttons = container.querySelectorAll<HTMLButtonElement>(
    "[data-testid=design-choose-implementation]",
  );
  assert.equal(buttons.length, 2);
  assert.equal(buttons[1]!.disabled, false);
  await act(async () => {
    buttons[1]!.click();
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
  assert.equal(pending?.prototype.versionHash, f.alternatives[1]!.latestVersionHash);
  assert.equal(pending?.frame.id, "phone");
  assert.ok(container.querySelector("[data-testid=design-implementation-context]"));
  assert.equal(
    await readFile(f.alternatives[1]!.path, "utf8"),
    "<!doctype html><h1>Alternative B</h1>",
    "choosing a design never edits the production file",
  );
  const remove = container.querySelector<HTMLButtonElement>("[aria-label='Remove chosen design']")!;
  await act(async () => remove.click());
  assert.equal(pending, null);
  assert.equal(container.querySelector("[data-testid=design-implementation-context]"), null);
});

test("the ordinary mounted composer submits the typed design and only clears it on acceptance", async (t) => {
  const f = await fixture(t);
  const { ConversationComposer } = await import("../src/v4/ConversationComposer.js");
  const services = {
    ...f.services,
    settingService: { get: async () => ({}), update: async () => ({}) },
    broadcastService: { send: async () => {}, onMessage: () => ({ dispose() {} }) },
    clientConfigService: { getSnapshot: async () => ({ pluginStoreOrder: null }) },
    orvletAgentService: {},
    systemService: {},
    credentialService: {},
    // The composer Skills button (row 2082) watches the skill folders only when the skills service can list roots.
    skillsService: {},
  } as unknown as IServiceAccessor;
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  t.after(async () => {
    await act(async () => root.unmount());
    container.remove();
  });
  const calls: Array<{ text: string; selection?: DesignImplementationSelection }> = [];
  let accept = false;
  const props = {
    snapshot: null,
    sessionId: "task",
    draftMode: true,
    workspacePath: f.project,
    composerDraft: { text: "Implement the chosen design", updatedAt: 1 },
    updateComposerContent() {},
    replaceComposerDraft() {},
    autoFocusEnabled: false,
    attachmentPut: async () => {
      throw new Error("No upload is expected");
    },
    onStop() {},
    onSelectModel() {},
    onSelectThought() {},
    onSwitchMode() {},
    async onSendText(text: string, options?: { selectedDesign?: DesignImplementationSelection }) {
      calls.push({ text, selection: options?.selectedDesign });
      return accept ? ("sent" as const) : ("blocked" as const);
    },
  };
  await act(async () =>
    root.render(
      <OrvletIntlProvider>
        <PlatformProvider platform={f.platform}>
          <ServiceProvider services={services}>
            <TabStoreProvider>
              <TooltipProvider>
                <ConversationComposer {...props} />
              </TooltipProvider>
            </TabStoreProvider>
          </ServiceProvider>
        </PlatformProvider>
      </OrvletIntlProvider>,
    ),
  );
  await act(async () =>
    window.dispatchEvent(
      new CustomEvent(DESIGN_IMPLEMENTATION_CHOOSE_EVENT, {
        detail: f.selection,
        cancelable: true,
      }),
    ),
  );
  assert.ok(container.querySelector("[data-testid=design-implementation-context]"));
  assert.equal(calls.length, 0, "selection alone sends no input");
  const send = container.querySelector<HTMLButtonElement>("button[type=submit]")!;
  assert.ok(send);
  assert.equal(send.disabled, false);
  await act(async () => {
    send.click();
    await new Promise((resolve) => setTimeout(resolve, 25));
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.selection?.prototype.versionHash, f.selection.prototype.versionHash);
  assert.ok(
    container.querySelector("[data-testid=design-implementation-context]"),
    "refused input retains the chosen design",
  );
  accept = true;
  await act(async () => {
    send.click();
    await new Promise((resolve) => setTimeout(resolve, 25));
  });
  assert.equal(calls.length, 2);
  assert.equal(container.querySelector("[data-testid=design-implementation-context]"), null);
});

test("composer selection never transfers to another task, remote owner, reconnect or service", async (t) => {
  const f = await fixture(t);
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  t.after(async () => {
    await act(async () => root.unmount());
    container.remove();
  });
  let pending: DesignImplementationSelection | null = null;
  function Probe({ scope, owner }: { scope: DesignImplementationScope; owner: object }) {
    const context = useDesignImplementationSelection(scope, true, owner);
    pending = context.selection;
    return <output>{context.selection?.prototype.versionHash ?? ""}</output>;
  }
  const original = { taskId: "task", workspacePath: f.project };
  const render = async (scope: DesignImplementationScope, owner = f.services) => {
    await act(async () => root.render(<Probe scope={scope} owner={owner} />));
  };
  const choose = async (selection: DesignImplementationSelection) => {
    const event = new CustomEvent(DESIGN_IMPLEMENTATION_CHOOSE_EVENT, {
      detail: selection,
      cancelable: true,
    });
    await act(async () => window.dispatchEvent(event));
    return event.defaultPrevented;
  };
  await render(original);
  assert.equal(await choose(f.selection), true);
  assert.ok(pending);
  await render({ ...original, taskId: "other" });
  assert.equal(pending, null);
  assert.equal(await choose(f.selection), false);
  await render({ ...original, workspaceIdentity: "remote:owner-a", remoteSessionId: "old" });
  const remote = { ...f.selection, workspaceIdentity: "remote:owner-a", remoteSessionId: "old" };
  assert.equal(await choose(remote), true);
  await render({ ...original, workspaceIdentity: "remote:owner-b", remoteSessionId: "old" });
  assert.equal(pending, null);
  assert.equal(await choose(remote), false);
  await render({ ...original, workspaceIdentity: "remote:owner-a", remoteSessionId: "new" });
  assert.equal(await choose(remote), false);
  await render(original);
  assert.equal(await choose(f.selection), true);
  await render(original, {} as IServiceAccessor);
  assert.equal(pending, null);
});

test("late owner preparation cannot attach to a replacement task", async (t) => {
  const f = await fixture(t);
  let resolve!: (selection: DesignImplementationSelection) => void;
  const response = new Promise<DesignImplementationSelection>((done) => {
    resolve = done;
  });
  const services = {
    ...f.services,
    artifactService: {
      ...f.services.artifactService,
      prepareDesignImplementation: () => response,
    },
  } as IServiceAccessor;
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  t.after(async () => {
    await act(async () => root.unmount());
    container.remove();
  });
  let choose!: ReturnType<typeof useDesignImplementation>;
  function Probe({ tab }: { tab: ArtifactSidePaneTab }) {
    choose = useDesignImplementation(tab);
    return null;
  }
  const render = async (tab: ArtifactSidePaneTab) =>
    act(async () =>
      root.render(
        <ServiceProvider services={services}>
          <TabStoreProvider>
            <Probe tab={tab} />
          </TabStoreProvider>
        </ServiceProvider>,
      ),
    );
  let events = 0;
  const listener = (event: Event) => {
    events++;
    event.preventDefault();
  };
  window.addEventListener(DESIGN_IMPLEMENTATION_CHOOSE_EVENT, listener);
  t.after(() => window.removeEventListener(DESIGN_IMPLEMENTATION_CHOOSE_EVENT, listener));
  await render(f.tab);
  const request = choose(
    f.selection.prototype.artifactId,
    f.selection.prototype.versionHash,
    "phone",
    f.decision,
  );
  await render({ ...f.tab, taskId: "replacement" });
  await act(async () => {
    resolve(f.selection);
    await request;
  });
  assert.equal(events, 0, "the replaced owner cannot deliver its late preparation");
});

test("an existing external task forwards exact design through guarded command without model or mode", async (t) => {
  const f = await fixture(t);
  const calls: Array<{ type: string; payload: Record<string, unknown> }> = [];
  const input = {
    text: "Implement B",
    selectedDesign: f.selection,
    attachments: [],
    sessionId: "task",
    workspaceKey: f.project,
    dispatchCommand: async (type: string, payload: Record<string, unknown>) => {
      calls.push({ type, payload });
      return { commandId: "external", status: "accepted" as const };
    },
    onDraftCreated() {},
  };
  assert.equal(await sendExternalAgentText(input), "sent");
  assert.equal(calls[0]!.type, "sendDesignImplementation");
  assert.equal(calls[0]!.payload.selectedDesign, f.selection);
  assert.equal(calls[0]!.payload.modelSelection, undefined);
  assert.equal(calls[0]!.payload.mode, undefined);
  // Renderer-side owner refusals carry the Host's reason code so the composer shows the
  // actionable message instead of a generic send failure.
  const ownerRefusal = {
    name: "DesignImplementationScopeError",
    reasonCode: "guard.designSelectionOwner",
  };
  await assert.rejects(sendExternalAgentText({ ...input, sessionId: "other" }), ownerRefusal);
  await assert.rejects(sendExternalAgentText({ ...input, sessionId: null }), ownerRefusal);
  assert.equal(
    calls.length,
    1,
    "a selected design cannot silently transfer into another or draft task",
  );
});

test("accepted design input retains optimistic recovery until authoritative input appears", async (t) => {
  const topic = "conversation/task";
  const transport = {
    subscribe: async () => ({
      ack: { subscriptionId: "sub", mode: "snapshot", logEpoch: "epoch" },
    }),
    activate() {},
    unsubscribe: async () => {},
    onFrame: () => () => {},
    onAssemblyFault: () => () => {},
    onRuntimeRestart: () => () => {},
  };
  const store = new ConversationProjectionStore(topic, transport as never);
  t.after(() => store.close());
  await store.connect();
  const snapshot = new ConversationTopicPublisher("task", "epoch").getSnapshot();
  const frame = (next: typeof snapshot) => ({
    topic,
    subscriptionId: "sub",
    fromSeq: 0,
    toSeq: next.seq,
    sentAt: new Date().toISOString(),
    payload: { kind: "snapshot" as const, snapshot: next },
  });
  store.handleFrame(frame(snapshot), { deliveryKind: "initial" });
  store.markCommandPending({
    commandId: "selected",
    type: "sendDesignImplementation",
    issuedAt: Date.now(),
  });
  store.expectAcceptedInputProjection("selected");
  store.handleFrame(
    frame({
      ...snapshot,
      seq: 1,
      revision: 1,
      pendingCommands: [
        { commandId: "selected", type: "sendDesignImplementation", issuedAt: Date.now() } as never,
      ],
    }),
    { deliveryKind: "online" },
  );
  assert.equal(
    store.getState().optimisticCommands.length,
    1,
    "an ACK-only projection cannot suppress accepted-input recovery",
  );
  store.handleFrame(
    frame({
      ...snapshot,
      seq: 2,
      revision: 2,
      queue: { items: [{ sourceCommandId: "selected", queueItemId: "q" } as never] },
    }),
    { deliveryKind: "online" },
  );
  assert.equal(
    store.getState().optimisticCommands.length,
    0,
    "authoritative queued input settles the existing overlay",
  );
});

test("a reconnect cannot consume or resend a design recovery entry for the earlier session", async (t) => {
  const f = await fixture(t);
  const selectedDesign = {
    ...f.selection,
    workspaceIdentity: "remote:owner",
    remoteSessionId: "connection-a",
  };
  const envelope = {
    commandId: "design-replay-reconnect",
    clientId: "client",
    sessionId: "task",
    issuedAt: Date.now(),
    type: "sendDesignImplementation",
    payload: { text: "Implement B", selectedDesign },
  } as const;
  t.after(() => pendingCommandRegistry.settle("task", envelope.commandId));
  pendingCommandRegistry.record(envelope);
  pendingCommandRegistry.applyAck(envelope, {
    commandId: envelope.commandId,
    status: "failed",
    reasonCode: "fault.command.inputDiscardedOnRestart",
    revisionAtDecision: 0,
  });
  const recovery = pendingCommandRegistry
    .listRecoverable("task")
    .find((entry) => entry.commandId === envelope.commandId)!;
  assert.ok(recovery);
  const next = {
    taskId: "task",
    workspacePath: f.project,
    workspaceIdentity: "remote:owner",
    remoteSessionId: "connection-b",
  };
  assert.throws(
    () =>
      assertDesignImplementationDispatchScope(
        recovery.replay.type,
        recovery.replay.kind === "input" ? recovery.replay.payload : null,
        next,
      ),
    { reasonCode: "guard.designSelectionOwner", message: /project connection/ },
  );
  assert.equal(
    pendingCommandRegistry
      .listRecoverable("task")
      .some((entry) => entry.commandId === envelope.commandId),
    true,
    "refusal keeps the unconsumed recovery entry",
  );
  assertDesignImplementationDispatchScope(envelope.type, envelope.payload, {
    ...next,
    remoteSessionId: "connection-a",
  });
  const replay = pendingCommandRegistry.consumeReplay({
    sessionId: "task",
    commandId: envelope.commandId,
  })!;
  assert.equal(
    (replay.payload.selectedDesign as DesignImplementationSelection).remoteSessionId,
    "connection-a",
  );
  assert.throws(
    () => assertDesignImplementationDispatchScope(replay.type, replay.payload, next),
    { reasonCode: "guard.designSelectionOwner", message: /project connection/ },
    "central dispatch also refuses an old consumed payload",
  );
  assert.doesNotThrow(
    () => assertDesignImplementationDispatchScope("sendText", { text: "ordinary" }, null),
    "ordinary replay remains unchanged",
  );
});
