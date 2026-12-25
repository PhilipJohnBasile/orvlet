// Run from the repository root with:
// pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/collabInbox.row3155.test.tsx
// specs/collab-guest-inbox-row3155.md: the mounted owner panel's Send/Dismiss, and the sharing
// window relay's session/scope check, held result, cancel race and end-share cleanup.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type {
  CollabInboxCancel,
  CollabInboxHoldAdmission,
  CollabInboxHoldParams,
  CollabInboxRequestParams,
  CollabInboxRequestView,
  CollabInboxUpload,
  CollabState,
} from "@orvlet/shared";
import { CollabInboxPanel } from "../src/collab/CollabInboxPanel.js";
import { CollabInboxBridge, type CollabInboxPlatform } from "../src/collab/CollabInboxOwner.js";
import type { CollabInboxUiService } from "../src/collab/collabInboxService.js";

void testDom;
void React;
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const scope = { taskId: "task-1", workspacePath: "/workspace/project" };
const session = {
  sessionId: "session-1",
  taskId: "task-1",
  ownedHere: true,
  guests: [{ id: "guest-1", name: "Sam" }],
} as unknown as CollabState["session"];

const request: CollabInboxRequestView = {
  requestId: "request-1",
  sessionId: "session-1",
  guestId: "guest-1",
  guest: "Sam",
  text: "Please check the log",
  receivedAt: 1,
  status: "held",
  files: [{ fileId: "file-1", name: "shot.png", mediaType: "image/png", bytes: 2048 }],
};

function fakeService(overrides: Partial<CollabInboxUiService> = {}): CollabInboxUiService {
  return {
    hold: async () => ({ ok: true, request }),
    list: async () => [request],
    send: async () => ({ ok: true }),
    cancel: async () => ({ ok: true }),
    dismiss: async () => ({ ok: true }),
    endShare: async () => 0,
    retainGuests: async () => 0,
    onDidChange: () => ({ dispose() {} }),
    ...overrides,
  };
}

async function render(element: React.ReactElement): Promise<{ container: HTMLDivElement; root: ReturnType<typeof createRoot> }> {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(element);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  return { container, root };
}

test("the owner panel lists a held request and Send/Dismiss carry the exact session and task scope", async () => {
  const sends: CollabInboxRequestParams[] = [];
  const dismisses: CollabInboxRequestParams[] = [];
  const service = fakeService({
    send: async (params) => {
      sends.push(params);
      return { ok: true };
    },
    dismiss: async (params) => {
      dismisses.push(params);
      return { ok: true };
    },
  });
  const { container, root } = await render(
    <CollabInboxPanel sessionId="session-1" scope={scope} service={service} />,
  );
  assert.match(container.textContent ?? "", /Held guest requests/u);
  assert.match(container.textContent ?? "", /current permission mode/u);
  assert.match(container.textContent ?? "", /Sam/u);
  assert.match(container.textContent ?? "", /shot\.png/u);
  const send = container.querySelector('[data-testid="collab-inbox-send"]') as HTMLButtonElement;
  const dismiss = container.querySelector('[data-testid="collab-inbox-dismiss"]') as HTMLButtonElement;
  await act(async () => send.click());
  assert.deepEqual(sends, [{ requestId: "request-1", sessionId: "session-1", task: scope }]);
  await act(async () => dismiss.click());
  assert.deepEqual(dismisses, [{ requestId: "request-1", sessionId: "session-1", task: scope }]);
  await act(async () => root.unmount());
});

test("the sharing window relay holds an upload for its own session and reports failed for another", async () => {
  const holds: CollabInboxHoldParams[] = [];
  const results: unknown[] = [];
  let upload: ((value: CollabInboxUpload) => void) | null = null;
  const platform: CollabInboxPlatform = {
    onCollabInboxUpload(handler) {
      upload = handler;
      return () => undefined;
    },
    onCollabInboxCancel() {
      return () => undefined;
    },
    reportCollabInboxResult(result) {
      results.push(result);
    },
  };
  const service = fakeService({
    hold: async (params): Promise<CollabInboxHoldAdmission> => {
      holds.push(params);
      return { ok: true, request };
    },
  });
  const { root } = await render(
    <CollabInboxBridge session={session} scope={scope} service={service} platform={platform} />,
  );
  assert.ok(upload);
  const payload = {
    requestId: "request-1",
    sessionId: "session-1",
    taskId: "task-1",
    guestId: "guest-1",
    guest: "Sam",
    text: "Please check the log",
    files: [{ fileId: "file-1", name: "shot.png", mediaType: "image/png", bytes: 4, path: "/tmp/main-staging/file-1" }],
  };
  await act(async () => {
    upload?.(payload);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  assert.equal(holds.length, 1);
  assert.deepEqual(holds[0]?.task, scope);
  assert.equal(holds[0]?.guestId, "guest-1");
  assert.deepEqual(results, [{ requestId: "request-1", outcome: "held" }]);

  await act(async () => {
    upload?.({ ...payload, sessionId: "old-session" });
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  assert.deepEqual(results.at(-1), { requestId: "request-1", outcome: "stale", message: "This sharing session ended." });
  await act(async () => root.unmount());
});

test("a cancel that races a hold dismisses the record, and losing the session ends the share", async () => {
  let release: ((admission: CollabInboxHoldAdmission) => void) | null = null;
  let upload: ((value: CollabInboxUpload) => void) | null = null;
  let cancel: ((value: CollabInboxCancel) => void) | null = null;
  const dismisses: CollabInboxRequestParams[] = [];
  const ends: string[] = [];
  const results: unknown[] = [];
  const platform: CollabInboxPlatform = {
    onCollabInboxUpload(handler) {
      upload = handler;
      return () => undefined;
    },
    onCollabInboxCancel(handler) {
      cancel = handler;
      return () => undefined;
    },
    reportCollabInboxResult(result) {
      results.push(result);
    },
  };
  const service = fakeService({
    hold: async () =>
      new Promise<CollabInboxHoldAdmission>((resolve) => {
        release = resolve;
      }),
    cancel: async (params) => {
      if (!dismisses.some((p) => p.requestId === params.requestId)) dismisses.push(params);
      return { ok: true };
    },
    endShare: async (params) => {
      ends.push(params.sessionId);
      return 1;
    },
  });
  const { root } = await render(
    <CollabInboxBridge session={session} scope={scope} service={service} platform={platform} />,
  );
  const payload = {
    requestId: "request-2",
    sessionId: "session-1",
    taskId: "task-1",
    guestId: "guest-1",
    guest: "Sam",
    text: "hello",
    files: [],
  };
  await act(async () => {
    upload?.(payload);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await act(async () => {
    cancel?.({ requestId: "request-2", sessionId: "session-1" });
    release?.({ ok: true, request: { ...request, requestId: "request-2" } });
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  assert.deepEqual(dismisses.map((params) => params.requestId), ["request-2"]);
  assert.deepEqual(results.at(-1), { requestId: "request-2", outcome: "failed", message: "The guest stopped uploading." });

  await act(async () => {
    root.render(<CollabInboxBridge session={null} scope={scope} service={service} platform={platform} />);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  assert.deepEqual(ends, ["session-1"]);
  await act(async () => root.unmount());
});

test("mounted remote relay transfers paths with exact identity and remote session before hold", async () => {
  const remoteScope = { ...scope, workspaceIdentity: "remote:ssh:one:/workspace/project", remoteSessionId: "remote-one" };
  let upload: ((value: CollabInboxUpload) => void) | undefined;
  const stages: unknown[] = []; const holds: CollabInboxHoldParams[] = []; const cleanup: string[] = [];
  const transfer = {
    async stage(params: Record<string, unknown>) { stages.push(params); return { operationId: String(params.operationId), ref: "/remote-native/staged-file", bytes: 4, staged: true }; },
    async cleanup(id: string) { cleanup.push(id); }, async cancel() {}, async adopt() {},
    onDynamicProgress: () => () => ({ dispose() {} }),
  };
  const { root } = await render(<CollabInboxBridge session={session} scope={remoteScope}
    service={fakeService({ hold: async (params) => { holds.push(params); return { ok: true, request }; } })}
    transfer={transfer as never} platform={{ onCollabInboxUpload: (handler) => { upload = handler; return () => {}; } }} />);
  await act(async () => {
    upload!({ requestId: "remote-request", sessionId: "session-1", taskId: "task-1", guestId: "guest-1", guest: "Sam", text: "hello", files: [{ fileId: "f", name: "note.txt", mediaType: "text/plain", bytes: 4, path: "/desktop-native/upload" }] });
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  assert.equal(stages.length, 1, "remote hold must never see the desktop path without transfer");
  assert.equal(holds[0]?.files[0]?.path, "/remote-native/staged-file");
  assert.deepEqual(holds[0]?.task, remoteScope);
  const staged = stages[0] as Record<string, unknown>;
  assert.equal(staged.workspaceIdentity, remoteScope.workspaceIdentity); assert.equal(staged.remoteSessionId, remoteScope.remoteSessionId);
  assert.equal(staged.sessionId, remoteScope.taskId);
  assert.deepEqual(cleanup, [staged.operationId]);
  await act(async () => root.unmount());
});
