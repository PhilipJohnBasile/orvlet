// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/imageEditorAndComposerEditScope.row3324.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { QueueState } from "@orvlet/shared/orvlet-protocol-v4";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { TooltipProvider } from "../src/components/ui/tooltip.js";
import { ImagePreviewDialog } from "../src/components/ai-elements/image-preview-dialog.js";
import {
  applyRedactionsToCanvas,
  captureImageComposerTarget,
  clientToNaturalPoint,
  redoHistory,
  registerImageComposerTarget,
  undoHistory,
  updateHistory,
  type Annotation,
  type History,
} from "../src/image-preview-editor/index.js";
import {
  applyQueueItemsConfig,
  ComposerEditBar,
  composerEditSessionKey,
  createComposerEditScopeId,
  deriveQueueItemLockState,
  isComposerEditScopeId,
  planQueueConfigApply,
  QueueEditLockCoordinator,
  readIsolatedEditDraft,
  updateIsolatedEditDraft,
  useComposerEditStore,
  type QueueItemWithEditLock,
} from "../src/composer-edit-mode/index.js";
import { ConversationQueuePanel } from "../src/v4/ConversationQueuePanel.js";
import { persistV4ComposerDraft, readV4ComposerDraft } from "../src/v4/composer/composerDraftStore.js";

// ── 1. Image Preview Editor: geometry, destructive pixel redaction, composer target, & dialog ──

test("applyRedactionsToCanvas covers redacted regions with solid blocks rounded outward and ignores other tools", () => {
  const calls: Array<{ fill: unknown; rect: number[] }> = [];
  const context = {
    fillStyle: "" as string | CanvasGradient | CanvasPattern,
    save() {},
    restore() {},
    fillRect(...rect: number[]) {
      calls.push({ fill: this.fillStyle, rect });
    },
  };
  const mark = { color: "#f00", width: 2 };
  applyRedactionsToCanvas(context, [
    { ...mark, id: "a", tool: "redact", points: [{ x: 12.4, y: 9.6 }, { x: 4.6, y: 4.2 }] },
    { ...mark, id: "b", tool: "rectangle", points: [{ x: 0, y: 0 }, { x: 3, y: 3 }] },
    { ...mark, id: "c", tool: "redact", points: [{ x: 1, y: 1 }] },
  ]);
  // An opaque fill, never averaged tiles: a mosaic keeps enough signal to reconstruct text.
  assert.deepEqual(calls, [{ fill: "#0f1117", rect: [4, 4, 9, 6] }]);
});

test("image editor geometry, undo/redo history, and synchronous composer target registry behave deterministically", () => {
  const mapped = clientToNaturalPoint(
    { x: 150, y: 125 },
    { left: 50, top: 25, width: 200, height: 200 },
    { width: 1000, height: 800 },
  );
  assert.deepEqual(mapped, { x: 500, y: 400 });

  let history: History<Annotation> = { past: [], present: [], future: [] };
  const stroke: Annotation = {
    id: "a1",
    tool: "pen",
    points: [{ x: 10, y: 10 }, { x: 40, y: 50 }],
    color: "#ef4444",
    width: 3,
  };
  history = updateHistory(history, [stroke]);
  assert.equal(history.present.length, 1);
  history = undoHistory(history);
  assert.equal(history.present.length, 0);
  history = redoHistory(history);
  assert.equal(history.present.length, 1);

  const appended: File[] = [];
  const unregister = registerImageComposerTarget({
    append: (file) => {
      appended.push(file);
      return true;
    },
  });
  const captured = captureImageComposerTarget();
  assert.ok(captured);
  assert.equal(captured!.append(new File(["png"], "shot-edited.png", { type: "image/png" })), true);
  assert.equal(appended.length, 1);

  // Unregistering immediately invalidates previously captured handles so switching chats cannot leak images.
  unregister();
  assert.equal(captured!.append(new File(["png"], "late.png", { type: "image/png" })), false);
  assert.equal(captureImageComposerTarget(), null);
});

test("ImagePreviewDialog Annotate toggle mounts toolbar with Redact tool, supports undo/redo shortcuts, and guards unsaved close", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  let openState = true;

  const render = () =>
    root.render(
      <OrvletIntlProvider>
        <TooltipProvider>
          <ImagePreviewDialog
            open={openState}
            onOpenChange={(next) => {
              openState = next;
            }}
            initialIndex={0}
            items={[{ alt: "Screenshot", filename: "secret.png", src: "data:image/png;base64,AAAA" }]}
          />
        </TooltipProvider>
      </OrvletIntlProvider>,
    );

  await act(async () => render());
  try {
    const doc = container.ownerDocument;
    const annotateButton = doc.querySelector<HTMLButtonElement>("[data-testid='media-viewer-annotate']");
    assert.ok(annotateButton, "Annotate toggle is present for images");
    assert.equal(annotateButton.getAttribute("aria-pressed"), "false");

    await act(async () => annotateButton.click());
    assert.equal(annotateButton.getAttribute("aria-pressed"), "true");

    const toolbar = doc.querySelector("[data-testid='image-editor-toolbar']");
    assert.ok(toolbar, "ImageEditorToolbar renders when Annotate is active");
    const redactTool = doc.querySelector<HTMLButtonElement>("[data-image-preview-tool='redact']");
    assert.ok(redactTool, "Redact secrets tool is available in toolbar");

    // Simulate image load so natural dimensions are active.
    const img = doc.querySelector<HTMLImageElement>("[data-testid='image-editor-viewport'] img")!;
    Object.defineProperty(img, "naturalWidth", { value: 800, configurable: true });
    Object.defineProperty(img, "naturalHeight", { value: 600, configurable: true });
    await act(async () => {
      img.dispatchEvent(new testDom.window.Event("load"));
    });

    // Select redact tool and draw a redaction rectangle on the surface.
    await act(async () => redactTool.click());
    const surface = doc.querySelector<HTMLDivElement>("[data-image-preview-surface]")!;
    surface.getBoundingClientRect = () =>
      ({ left: 0, top: 0, width: 800, height: 600, right: 800, bottom: 600, x: 0, y: 0, toJSON: () => ({}) });

    await act(async () => {
      surface.dispatchEvent(new testDom.window.MouseEvent("pointerdown", { bubbles: true, button: 0, clientX: 100, clientY: 100 }));
      surface.dispatchEvent(new testDom.window.MouseEvent("pointermove", { bubbles: true, button: 0, clientX: 300, clientY: 200 }));
      surface.dispatchEvent(new testDom.window.MouseEvent("pointerup", { bubbles: true, button: 0, clientX: 300, clientY: 200 }));
    });
    assert.ok(doc.querySelector("[data-annotation-tool='redact']"), "redaction box rendered in SVG overlay");
    assert.ok(doc.querySelector("[data-testid='image-editor-add-to-chat']"), "Add to chat action shown when dirty");

    // Pressing Escape while dirty triggers the unsaved-change confirmation dialog rather than closing immediately.
    await act(async () => {
      testDom.window.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    assert.ok(doc.querySelector("[data-testid='image-editor-unsaved-dialog']"), "unsaved-change guard opens");
    assert.equal(openState, true);

    // Keep editing closes the guard while keeping the annotation; Cmd+Z undoes it cleanly.
    const keepButton = [...doc.querySelectorAll<HTMLButtonElement>("button")].find(
      (btn) => btn.textContent?.trim() === "Keep editing",
    )!;
    await act(async () => keepButton.click());
    assert.equal(doc.querySelector("[data-testid='image-editor-unsaved-dialog']"), null);

    await act(async () => {
      testDom.window.dispatchEvent(
        new testDom.window.KeyboardEvent("keydown", { key: "z", metaKey: true, bubbles: true }),
      );
    });
    assert.equal(doc.querySelector("[data-annotation-tool='redact']"), null, "Cmd+Z undid annotation");

    await act(async () => {
      testDom.window.dispatchEvent(
        new testDom.window.KeyboardEvent("keydown", { key: "z", metaKey: true, shiftKey: true, bubbles: true }),
      );
    });
    assert.ok(doc.querySelector("[data-annotation-tool='redact']"), "Cmd+Shift+Z redid annotation");
  } finally {
    await act(async () => root.unmount());
  }
});

// ── 2. Isolated Composer editScope, Queue editLock, and Non-Escalating applyQueueItemsConfig ──

test("isolated composer editScope keeps unsent normal draft intact without writing edit drafts to localStorage", () => {
  useComposerEditStore.getState().resetAll();
  const workspacePath = "/repo/orvlet";
  const sessionId = "sess-42";

  // User has an unsent draft in the normal composer scope.
  persistV4ComposerDraft(workspacePath, undefined, sessionId, {
    text: "My important unsent draft",
    mode: "build",
  });

  // Entering edit mode creates an isolated in-memory editScope.
  const editScopeId = createComposerEditScopeId(sessionId);
  assert.equal(isComposerEditScopeId(editScopeId), true);
  assert.equal(isComposerEditScopeId(sessionId), false);

  const key = composerEditSessionKey(workspacePath, sessionId);
  useComposerEditStore.getState().begin(
    key,
    {
      target: { kind: "queueItem", queueItemId: "q-1" },
      scopeId: editScopeId,
      inputKind: "sendText",
      loadedText: "Original queued prompt",
      lockConfirmed: true,
    },
    {
      text: "Original queued prompt",
      attachments: [],
      config: { mode: "build" },
    },
  );
  updateIsolatedEditDraft(editScopeId, { text: "Edited queued prompt" });
  assert.equal(readIsolatedEditDraft(editScopeId)?.text, "Edited queued prompt");

  // Normal composer draft in localStorage is completely untouched, and editScope never leaked to localStorage.
  assert.equal(readV4ComposerDraft(workspacePath, undefined, sessionId)?.text, "My important unsent draft");
  assert.equal(readV4ComposerDraft(workspacePath, undefined, editScopeId), null);

  // Ending edit mode removes the in-memory edit draft and leaves the original draft intact.
  useComposerEditStore.getState().end(key);
  assert.equal(readIsolatedEditDraft(editScopeId), undefined);
  assert.equal(readV4ComposerDraft(workspacePath, undefined, sessionId)?.text, "My important unsent draft");
});

test("QueueEditLockCoordinator handles acquire, orphan retry self-healing, and release-on-unmount", async () => {
  const dispatched: Array<{ type: string; payload: Record<string, unknown>; sessionId: string }> = [];
  let failFirstRelease = true;

  const coordinator = new QueueEditLockCoordinator(async (type, payload, sessionId) => {
    dispatched.push({ type, payload, sessionId });
    if (type === "releaseQueueItemEdit" && payload.queueItemId === "q-orphan" && failFirstRelease) {
      failFirstRelease = false;
      return { status: "rejected", reasonCode: "transient" } as never;
    }
    return { status: "accepted" } as never;
  });

  // Acquire succeeds and records lock.
  const acquired = await coordinator.acquire({
    sessionId: "sess-1",
    queueItemId: "q-1",
    editorId: "ed-self",
  });
  assert.equal(acquired.ok, true);
  assert.deepEqual(coordinator.listHeld("sess-1"), ["q-1"]);

  // Derived lock states distinguish self vs. other editors.
  assert.equal(
    deriveQueueItemLockState({ lock: { editorId: "ed-self" }, localEditorId: "ed-self" }).state,
    "locked_local",
  );
  assert.equal(
    deriveQueueItemLockState({ lock: { editorId: "ed-other" }, localEditorId: "ed-self" }).state,
    "locked_remote",
  );

  // Orphan lock heal retries after transient failure instead of abandoning the frozen item.
  const previous = new QueueEditLockCoordinator(async () => ({ status: "accepted" }) as never);
  const orphan = await previous.acquire({ sessionId: "sess-1", queueItemId: "q-orphan", editorId: "ed-self" });
  assert.ok(orphan.ok);
  const orphanItem = {
    queueItemId: "q-orphan",
    editLock: { editorId: "ed-self", leaseId: orphan.leaseId },
  } as unknown as QueueItemWithEditLock;
  const firstHeal = await coordinator.healOrphanLocks({
    sessionId: "sess-1",
    editorId: "ed-self",
    items: [orphanItem],
    activeEditQueueItemId: "q-1",
  });
  assert.deepEqual(firstHeal, []);
  const secondHeal = await coordinator.healOrphanLocks({
    sessionId: "sess-1",
    editorId: "ed-self",
    items: [orphanItem],
    activeEditQueueItemId: "q-1",
  });
  assert.deepEqual(secondHeal, ["q-orphan"]);

  // Release-on-unmount clears remaining held lock q-1.
  await coordinator.releaseAll("sess-1");
  assert.deepEqual(coordinator.listHeld("sess-1"), []);
  assert.ok(
    dispatched.some((entry) => entry.type === "releaseQueueItemEdit" && entry.payload.queueItemId === "q-1"),
  );
});

test("planQueueConfigApply and applyQueueItemsConfig propagate non-escalating model/mode changes and NEVER auto-escalate into Full access (yolo)", async () => {
  const modelA = { providerId: "local", modelId: "qwen3-8b" };
  const modelB = { providerId: "local", modelId: "qwen3-32b" };

  const items = [
    {
      queueItemId: "q-edited",
      kind: "sendText",
      mode: "build",
      modelSelection: modelA,
      dispatch: { state: "queued" },
    },
    {
      queueItemId: "q-eligible",
      kind: "sendText",
      mode: "build",
      modelSelection: modelA,
      dispatch: { state: "queued" },
    },
    {
      queueItemId: "q-locked",
      kind: "sendText",
      mode: "build",
      modelSelection: modelA,
      dispatch: { state: "queued" },
      editLock: { editorId: "ed-other" },
    },
    {
      queueItemId: "q-compact",
      kind: "compact",
      dispatch: { state: "queued" },
    },
  ] as unknown as QueueItemWithEditLock[];

  // Submitting mode: "yolo" alone MUST NOT escalate queued items.
  const yoloOnlyPlan = planQueueConfigApply(items, { mode: "yolo" }, { excludeQueueItemId: "q-edited" });
  assert.equal(yoloOnlyPlan, null, "yolo mode must never propagate to queued items");

  // Submitting mode: "yolo" + modelB propagates ONLY modelB and strips mode: "yolo".
  const dispatchedPayloads: Array<Record<string, unknown>> = [];
  const yoloWithModelResult = await applyQueueItemsConfig({
    sessionId: "sess-1",
    items,
    submitted: { mode: "yolo", modelSelection: modelB },
    excludeQueueItemId: "q-edited",
    dispatchCommand: async (_type, payload) => {
      dispatchedPayloads.push(payload);
      return { status: "accepted" } as never;
    },
  });
  assert.equal(yoloWithModelResult.applied, true);
  assert.equal(yoloWithModelResult.skippedFullAccessEscalation, true);
  assert.deepEqual(dispatchedPayloads[0], {
    queueItemIds: ["q-eligible"],
    modelSelection: modelB,
  });
  assert.equal("mode" in dispatchedPayloads[0]!, false, "yolo mode must be stripped from payload");

  // Non-escalating mode ("edit" or "plan") propagates cleanly to unlocked non-compact queued items.
  const safePlan = planQueueConfigApply(items, { mode: "plan" }, { excludeQueueItemId: "q-edited" });
  assert.deepEqual(safePlan, {
    queueItemIds: ["q-eligible"],
    mode: "plan",
    skippedFullAccessEscalation: false,
  });
});

test("ComposerEditBar and ConversationQueuePanel render isolated edit state, foreign editLock, and Unlock action", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  let cancelled = false;
  let focused = false;
  const unlocked: string[] = [];

  const queue = {
    autoDrain: true,
    items: [
      {
        queueItemId: "q-self",
        kind: "sendText",
        text: "Prompt being edited here",
        sourceCommandId: "cmd-1",
        clientId: "c1",
        attachments: [],
        delivery: { requested: "queue", admitted: "queue" },
        order: { admissionSeq: 1, queuePosition: 0 },
        steer: { state: "notRequested" },
        dispatch: { state: "queued" },
        admittedAt: 1,
      },
      {
        queueItemId: "q-other",
        kind: "sendText",
        text: "Prompt locked in another window",
        sourceCommandId: "cmd-2",
        clientId: "c1",
        attachments: [],
        delivery: { requested: "queue", admitted: "queue" },
        order: { admissionSeq: 2, queuePosition: 1 },
        steer: { state: "notRequested" },
        dispatch: { state: "queued" },
        admittedAt: 2,
      },
    ],
  } as unknown as QueueState;

  await act(async () =>
    root.render(
      <OrvletIntlProvider>
        <TooltipProvider>
          <ComposerEditBar
            target={{ kind: "queueItem", queueItemId: "q-self" }}
            invalidReason={null}
            onCancel={() => {
              cancelled = true;
            }}
          />
          <ConversationQueuePanel
            queue={queue}
            editingQueueItemId="q-self"
            editorId="ed-self"
            editLocks={{
              "q-self": { editorId: "ed-self" },
              "q-other": { editorId: "ed-other" },
            }}
            onEditItem={() => {}}
            onDeleteItem={() => {}}
            onReleaseEditLock={(id) => unlocked.push(id)}
            onFocusActiveEdit={() => {
              focused = true;
            }}
          />
        </TooltipProvider>
      </OrvletIntlProvider>,
    ),
  );

  try {
    const doc = container.ownerDocument;
    assert.ok(doc.querySelector("[data-testid='composer-edit-bar']"));
    const cancelBtn = doc.querySelector<HTMLButtonElement>("[data-testid='composer-edit-cancel']")!;
    await act(async () => cancelBtn.click());
    assert.equal(cancelled, true);

    const selfRow = doc.querySelector<HTMLLIElement>("li[data-queue-item-id='q-self']")!;
    assert.equal(selfRow.dataset.editing, "true");
    assert.equal(selfRow.dataset.editLockOwner, "self");
    await act(async () => selfRow.click());
    assert.equal(focused, true);

    const otherRow = doc.querySelector<HTMLLIElement>("li[data-queue-item-id='q-other']")!;
    assert.equal(otherRow.dataset.editLocked, "true");
    assert.equal(otherRow.dataset.editLockOwner, "other");
    assert.ok(doc.querySelector("[data-testid='queue-item-locked-badge-q-other']"));

    const unlockBtn = doc.querySelector<HTMLButtonElement>("[data-testid='queue-item-unlock-q-other']")!;
    assert.ok(unlockBtn);
    await act(async () => unlockBtn.click());
    assert.deepEqual(unlocked, ["q-other"]);
  } finally {
    await act(async () => root.unmount());
  }
});
