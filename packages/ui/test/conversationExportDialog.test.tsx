// specs/task-run-trace-export.md. Run:
// pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/conversationExportDialog.test.tsx
import "./domGlobals.js";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import type { IPlatformService, SaveFileResult, SessionDebugSnapshot } from "@orvlet/shared";
import { sessionDebugSnapshotSchema } from "@orvlet/shared";
import { conversationRowSchema } from "@orvlet/shared/orvlet-protocol-v4";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import type { ConversationProjectionStore } from "../src/v4/conversationProjectionStore.js";
import { requestConversationExport } from "../src/v4/conversationExportRequests.js";
import { useConversationExport } from "../src/v4/ConversationExportDialog.js";
import { testDom } from "./domGlobals.js";

const START = 1_760_000_000_000;

function rows() {
  return [
    conversationRowSchema.parse({
      rowId: 1,
      turnId: "turn-local",
      createdAt: START,
      createdAtSeq: 1,
      kind: "turnHeader",
      origin: "userInput",
      executionKind: "agent",
      state: "completedSuccess",
      startedAt: START,
      endedAt: START + 1_000,
      performance: { modelRequestCount: 1 },
    }),
    conversationRowSchema.parse({
      rowId: 2,
      turnId: "turn-local",
      createdAt: START + 700,
      createdAtSeq: 2,
      kind: "toolCall",
      toolCallId: "tool-local",
      toolName: "Read",
      status: "success",
      inputText: "{}",
      startedAt: START + 700,
      endedAt: START + 900,
    }),
  ];
}

function debugSnapshot(): SessionDebugSnapshot {
  return sessionDebugSnapshotSchema.parse({
    sessionId: "task-local",
    rounds: [
      {
        eventKey: "event-local",
        requestId: "request-local",
        turnId: "turn-local",
        timing: { durationMs: 600, admissionWaitMs: 5, firstEventMs: 20, firstContentMs: 30 },
        requestIndex: 1,
        recordedAt: START + 650,
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        hitRate: null,
        generationDurationMs: 570,
        tokensPerSecond: 8.8,
      },
    ],
    networkEntries: [],
    cache: null,
  });
}

function storeWith(read: () => Promise<unknown>) {
  return { readAllRowsForExport: read } as unknown as ConversationProjectionStore;
}

function Harness({
  sessionId,
  store,
  platform,
  workspaceIdentity,
}: {
  sessionId: string;
  store: ConversationProjectionStore;
  platform: Pick<IPlatformService, "saveFile">;
  workspaceIdentity: string;
}) {
  return useConversationExport({
    sessionId,
    store,
    title: "Local task",
    platform,
    workspaceRoot: "/work/project",
    workspacePath: "/work/project",
    workspaceIdentity,
  });
}

function mount(
  root: Root,
  props: React.ComponentProps<typeof Harness>,
  services: IServiceAccessor,
) {
  root.render(
    <ServiceProvider services={services}>
      <OrvletIntlProvider>
        <Harness {...props} />
      </OrvletIntlProvider>
    </ServiceProvider>,
  );
}

async function flush() {
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
}

async function dismissToast() {
  const closeButton = testDom.window.document.querySelector<HTMLButtonElement>(
    '#orvlet-toast-host button[aria-label="Close"]',
  );
  if (closeButton) await act(async () => closeButton.click());
}

async function openTraceFormat(sessionId: string) {
  await act(async () => {
    assert.equal(requestConversationExport({ taskId: sessionId, action: "export" }), true);
  });
  await flush();
  const traceButton = testDom.window.document.querySelector<HTMLButtonElement>(
    '[data-testid="conversation-export-format-otlp-json"]',
  );
  assert.ok(traceButton, "trace format is reachable from the task Export dialog");
  await act(async () => traceButton.click());
  await flush();
  await flush();
}

function setupRoot() {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  return { root, container };
}

function serviceAccessor(readSessionDebug: (params: unknown) => Promise<SessionDebugSnapshot>) {
  return {
    orvletAgentService: { readSessionDebug },
  } as unknown as IServiceAccessor;
}

test("task Export previews and locally saves the identical OTLP/JSON bytes after explicit Save", async () => {
  const { root, container } = setupRoot();
  const directory = await mkdtemp(join(tmpdir(), "orvlet-row1417-export-"));
  const debugReads: unknown[] = [];
  let saveCalls = 0;
  let savedPath = "";
  const platform = {
    async saveFile(payload: { data: ArrayBuffer; suggestedName: string }) {
      saveCalls += 1;
      savedPath = join(directory, payload.suggestedName);
      await writeFile(savedPath, new Uint8Array(payload.data));
      return { success: true, path: savedPath };
    },
  } as Pick<IPlatformService, "saveFile">;
  const services = serviceAccessor(async (params) => {
    debugReads.push(params);
    return debugSnapshot();
  });
  await act(async () =>
    mount(
      root,
      {
        sessionId: "task-local",
        store: storeWith(async () => rows()),
        platform,
        workspaceIdentity: "remote-workspace-42",
      },
      services,
    ),
  );
  try {
    await act(async () => {});
    await openTraceFormat("task-local");
    assert.equal(saveCalls, 0, "opening and previewing never writes a file");
    assert.deepEqual(debugReads, [
      {
        workspacePath: "/work/project",
        workspaceIdentity: "remote-workspace-42",
        sessionId: "task-local",
      },
    ]);
    const preview = testDom.window.document.querySelector<HTMLElement>(
      '[data-testid="conversation-export-preview"]',
    )!;
    assert.match(preview.textContent ?? "", /"resourceSpans"/u);
    assert.match(
      testDom.window.document.querySelector('[data-testid="conversation-export-trace-coverage"]')
        ?.textContent ?? "",
      /Coverage: complete/u,
    );
    const saveButton = testDom.window.document.querySelector<HTMLButtonElement>(
      '[data-testid="conversation-export-save"]',
    )!;
    assert.equal(saveButton.disabled, false);
    await act(async () => {
      saveButton.click();
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    // The local save and the toast complete asynchronously; under load they can outlast a fixed 10 ms pause.
    for (let waited = 0; waited < 3000 && !/Conversation exported/u.test(testDom.window.document.querySelector("#orvlet-toast-host")?.textContent ?? ""); waited += 20) {
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    }

    assert.equal(saveCalls, 1);
    const file = await readFile(savedPath, "utf8");
    assert.equal(file, preview.textContent, "the visible preview is the exact local file content");
    assert.match(savedPath, /Orvlet-task-run-\d{4}-\d{2}-\d{2}\.otlp\.json$/u);
    assert.equal((JSON.parse(file) as { resourceSpans: unknown[] }).resourceSpans.length, 1);
    assert.match(
      testDom.window.document.querySelector("#orvlet-toast-host")?.textContent ?? "",
      /Conversation exported/u,
    );
    await dismissToast();
  } finally {
    await act(async () => root.unmount());
    container.replaceChildren();
    await rm(directory, { recursive: true, force: true });
  }
});

test("save cancellation and save failure do not create a file or close the export dialog", async () => {
  for (const outcome of [
    { canceled: true, success: false },
    { success: false, error: "disk full" },
  ]) {
    const { root, container } = setupRoot();
    let saveCalls = 0;
    const platform = {
      async saveFile() {
        saveCalls += 1;
        return outcome;
      },
    } as Pick<IPlatformService, "saveFile">;
    const services = serviceAccessor(async () => debugSnapshot());
    await act(async () =>
      mount(
        root,
        {
          sessionId: "task-local",
          store: storeWith(async () => rows()),
          platform,
          workspaceIdentity: "local-workspace",
        },
        services,
      ),
    );
    try {
      await act(async () => {});
      await openTraceFormat("task-local");
      const saveButton = testDom.window.document.querySelector<HTMLButtonElement>(
        '[data-testid="conversation-export-save"]',
      )!;
      await act(async () => {
        saveButton.click();
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
      assert.equal(saveCalls, 1);
      assert.ok(
        testDom.window.document.querySelector('[data-testid="conversation-export-dialog"]'),
        "dialog stays available after cancel or failure",
      );
      if ("error" in outcome) {
        assert.match(
          testDom.window.document.querySelector("#orvlet-toast-host")?.textContent ?? "",
          /The conversation could not be exported/u,
        );
        await dismissToast();
      }
    } finally {
      await act(async () => root.unmount());
      container.replaceChildren();
    }
  }
});

test("shows and saves unknown request coverage when the public debug read is unavailable", async () => {
  const { root, container } = setupRoot();
  let saved = "";
  const platform = {
    async saveFile(payload: { data: ArrayBuffer }) {
      saved = new TextDecoder().decode(payload.data);
      return { success: true };
    },
  } as Pick<IPlatformService, "saveFile">;
  const services = serviceAccessor(async () => {
    throw new Error("session debug unavailable");
  });
  await act(async () =>
    mount(
      root,
      {
        sessionId: "task-local",
        store: storeWith(async () => rows()),
        platform,
        workspaceIdentity: "local-workspace",
      },
      services,
    ),
  );
  try {
    await openTraceFormat("task-local");
    const coverage = testDom.window.document.querySelector<HTMLElement>(
      '[data-testid="conversation-export-trace-coverage"]',
    )!;
    assert.match(coverage.textContent ?? "", /Coverage: unknown/u);
    assert.match(
      coverage.textContent ?? "",
      /1 model request span expected; observed timing is unavailable/u,
    );
    const saveButton = testDom.window.document.querySelector<HTMLButtonElement>(
      '[data-testid="conversation-export-save"]',
    )!;
    await act(async () => {
      saveButton.click();
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    assert.ok(saved.length > 0);
    const parsed = JSON.parse(saved) as {
      resourceSpans: Array<{
        resource: { attributes: Array<{ key: string; value: Record<string, unknown> }> };
      }>;
    };
    const attributes = parsed.resourceSpans[0]!.resource.attributes;
    assert.equal(
      attributes.find((item) => item.key === "orvlet.trace.coverage.status")?.value.stringValue,
      "unknown",
    );
    assert.equal(
      attributes.find((item) => item.key === "orvlet.trace.coverage.model_request_debug_available")
        ?.value.boolValue,
      false,
    );
    await dismissToast();
  } finally {
    await act(async () => root.unmount());
    container.replaceChildren();
  }
});

test("discards a debug read that completes after the task owner changes", async () => {
  const { root, container } = setupRoot();
  let finishOldDebug!: (value: SessionDebugSnapshot) => void;
  let saveCalls = 0;
  const platform = {
    async saveFile() {
      saveCalls += 1;
      return { success: true };
    },
  } as Pick<IPlatformService, "saveFile">;
  const services = serviceAccessor((params) => {
    const { sessionId } = params as { sessionId: string };
    if (sessionId === "task-old")
      return new Promise<SessionDebugSnapshot>((resolve) => {
        finishOldDebug = resolve;
      });
    return Promise.resolve(debugSnapshot());
  });
  const oldStore = storeWith(async () => rows());
  const newStore = storeWith(async () => rows());
  await act(async () =>
    mount(
      root,
      { sessionId: "task-old", store: oldStore, platform, workspaceIdentity: "remote-one" },
      services,
    ),
  );
  try {
    await act(async () => {});
    await act(async () => {
      assert.equal(requestConversationExport({ taskId: "task-old", action: "export" }), true);
    });
    await flush();
    const traceButton = testDom.window.document.querySelector<HTMLButtonElement>(
      '[data-testid="conversation-export-format-otlp-json"]',
    )!;
    await act(async () => traceButton.click());
    await flush();
    assert.equal(typeof finishOldDebug, "function", "old owner debug request is pending");

    await act(async () =>
      mount(
        root,
        { sessionId: "task-new", store: newStore, platform, workspaceIdentity: "remote-two" },
        services,
      ),
    );
    await act(async () => finishOldDebug(debugSnapshot()));
    await flush();
    assert.equal(saveCalls, 0);
    assert.equal(
      testDom.window.document.querySelector('[data-testid="conversation-export-dialog"]'),
      null,
      "changing task owner closes and clears the old preview",
    );
  } finally {
    await act(async () => root.unmount());
    container.replaceChildren();
  }
});


interface PendingSave {
  text: string;
  resolve: (result: SaveFileResult) => void;
  reject: (error: Error) => void;
}
function pendingPlatform() {
  const pending: PendingSave[] = [];
  const platform = {
    saveFile(payload: { data: ArrayBuffer }) {
      return new Promise<SaveFileResult>((resolve, reject) => {
        pending.push({ text: new TextDecoder().decode(payload.data), resolve, reject });
      });
    },
  } as Pick<IPlatformService, "saveFile">;
  return { pending, platform };
}
function saveButton() {
  const button = testDom.window.document.querySelector<HTMLButtonElement>(
    '[data-testid="conversation-export-save"]',
  );
  assert.ok(button);
  return button;
}
function captureExportToasts(): Set<Element> {
  return new Set(testDom.window.document.querySelectorAll("#orvlet-toast-host .rounded-2xl"));
}
function assertNoExportToast(previous: ReadonlySet<Element>) {
  for (const element of captureExportToasts()) {
    assert.ok(previous.has(element), "stale save must not emit another export toast");
  }
}

test("late old-owner save success, error and cancellation cannot settle a newer pending export", async () => {
  for (const outcome of ["success", "returned-error", "throw", "cancel"] as const) {
    const { root, container } = setupRoot();
    const { pending, platform } = pendingPlatform();
    const services = serviceAccessor(async () => debugSnapshot());
    try {
      await act(async () => mount(root, {
        sessionId: "save-old", store: storeWith(async () => rows()), platform, workspaceIdentity: "remote-old",
      }, services));
      await openTraceFormat("save-old");
      const originalPreview = testDom.window.document.querySelector('[data-testid="conversation-export-preview"]')!.textContent;
      await act(async () => { saveButton().click(); saveButton().click(); });
      assert.equal(pending.length, 1, "duplicate events before render admit one platform write");
      assert.equal(pending[0]!.text, originalPreview);
      await act(async () => mount(root, {
        sessionId: "save-new", store: storeWith(async () => rows()), platform, workspaceIdentity: "remote-new",
      }, services));
      await openTraceFormat("save-new");
      assert.equal(saveButton().disabled, false, "new owner is independent of the old pending write");
      await act(async () => saveButton().click());
      assert.equal(pending.length, 2);
      assert.equal(saveButton().disabled, true);
      const existingToasts = captureExportToasts();
      await act(async () => {
        if (outcome === "throw") pending[0]!.reject(new Error("old write failed"));
        else pending[0]!.resolve(outcome === "success" ? { success: true } :
          outcome === "cancel" ? { success: false, canceled: true } : { success: false, error: "old write failed" });
      });
      await flush();
      assert.ok(testDom.window.document.querySelector('[data-testid="conversation-export-dialog"]'));
      assert.equal(saveButton().disabled, true, "old finally cannot clear the newer operation's busy state");
      assertNoExportToast(existingToasts);
      assert.equal(pending[0]!.text, originalPreview, "the already admitted old write remains intact");
      await act(async () => pending[1]!.resolve({ success: true }));
      await flush();
      assert.equal(testDom.window.document.querySelector('[data-testid="conversation-export-dialog"]'), null);
      assert.match(testDom.window.document.querySelector("#orvlet-toast-host")?.textContent ?? "", /Conversation exported/u);
      await dismissToast();
    } finally {
      await act(async () => root.unmount());
      container.replaceChildren();
    }
  }
});

test("an owner round trip cannot revive an earlier save operation", async () => {
  const { root, container } = setupRoot();
  const { pending, platform } = pendingPlatform();
  const services = serviceAccessor(async () => debugSnapshot());
  const originalStore = storeWith(async () => rows());
  const originalOwner = { sessionId: "round-trip", store: originalStore, platform, workspaceIdentity: "same-identity" };
  try {
    await act(async () => mount(root, originalOwner, services));
    await openTraceFormat("round-trip");
    await act(async () => saveButton().click());
    await act(async () => mount(root, {
      sessionId: "other-task", store: storeWith(async () => rows()), platform, workspaceIdentity: "other-identity",
    }, services));
    await act(async () => mount(root, originalOwner, services));
    await openTraceFormat("round-trip");
    await act(async () => saveButton().click());
    assert.equal(pending.length, 2);
    const existingToasts = captureExportToasts();
    await act(async () => pending[0]!.resolve({ success: true }));
    await flush();
    assert.ok(testDom.window.document.querySelector('[data-testid="conversation-export-dialog"]'));
    assert.equal(saveButton().disabled, true, "equal owner key/store does not authorize an obsolete operation");
    assertNoExportToast(existingToasts);
    await act(async () => pending[1]!.resolve({ success: false, canceled: true }));
    await flush();
    assert.equal(saveButton().disabled, false);
    assertNoExportToast(existingToasts);
  } finally {
    await act(async () => root.unmount());
    container.replaceChildren();
  }
});

test("unmount invalidates save UI settlement while preserving the admitted platform operation", async () => {
  const { root, container } = setupRoot();
  const { pending, platform } = pendingPlatform();
  const services = serviceAccessor(async () => debugSnapshot());
  await act(async () => mount(root, {
    sessionId: "save-unmount", store: storeWith(async () => rows()), platform, workspaceIdentity: "local-identity",
  }, services));
  await openTraceFormat("save-unmount");
  await act(async () => saveButton().click());
  assert.equal(pending.length, 1);
  const existingToasts = captureExportToasts();
  await act(async () => root.unmount());
  await act(async () => pending[0]!.resolve({ success: true }));
  await flush();
  assertNoExportToast(existingToasts);
  assert.match(pending[0]!.text, /"resourceSpans"/u);
  container.replaceChildren();
});
