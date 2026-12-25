// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 3464: verify live registration of image-preview-editor composer target in useComposerAttachments.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test, { after } from "node:test";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Emitter } from "@orvlet/rpc";
import type { IServiceAccessor } from "@orvlet/services";
import { captureImageComposerTarget } from "../src/image-preview-editor/index.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { MAX_CHAT_ATTACHMENTS } from "../src/lib/chatAttachments.js";
import { useComposerAttachmentUploadStore } from "../src/store/composerAttachmentUploadStore.js";
import { useComposerAttachments } from "../src/v4/composer/useComposerAttachments.js";

after(() => testDom.window.close());

// Valid minimal 1x1 PNG bytes so checkImageFile accepts the exported annotated image.
const MINIMAL_PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x44, 0x41,
  0x54, 0x78, 0x9c, 0x63, 0x60, 0x00, 0x02, 0x00,
  0x00, 0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4,
  0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44,
  0xae, 0x42, 0x60, 0x82,
]);

function makeAnnotatedPng(name: string): File {
  return new File([MINIMAL_PNG_BYTES], name, { type: "image/png" });
}

function createServicesStub(): IServiceAccessor {
  const noopEvent = new Emitter<unknown>().event;
  return {
    settingService: {
      getAll: async () => ({}),
      get: async () => undefined,
      onDidChange: noopEvent,
    },
    promptAttachmentTransferService: {
      stage: async () => ({ ref: "staged-ref" }),
      adopt: async () => {},
      cancel: async () => {},
      cleanup: async () => {},
    },
  } as unknown as IServiceAccessor;
}

function ComposerAttachmentsProbe(props: {
  readonly workspacePath: string;
  readonly scopeId: string;
  readonly disabled?: boolean;
  readonly listenAddToChatEvents?: boolean;
}) {
  const api = useComposerAttachments({
    workspacePath: props.workspacePath,
    scopeId: props.scopeId,
    attachmentSessionId: null,
    attachmentPut: async () => ({
      ref: "att-ref",
      fileName: "redacted.png",
      mime: "image/png",
      bytes: MINIMAL_PNG_BYTES.byteLength,
    }),
    disabled: props.disabled,
    listenAddToChatEvents: props.listenAddToChatEvents ?? true,
  });

  return (
    <div data-testid="probe-attachments" data-count={String(api.attachments.length)}>
      {api.attachments.map((item) => (
        <span key={item.id} data-testid={`attached-${item.filename}`}>
          {item.filename}:{item.sizeBytes}
        </span>
      ))}
    </div>
  );
}

function wrapProviders(node: React.ReactNode) {
  return (
    <PlatformProvider platform={{} as never}>
      <ServiceProvider services={createServicesStub()}>
        <OrvletIntlProvider>{node}</OrvletIntlProvider>
      </ServiceProvider>
    </PlatformProvider>
  );
}

async function flushAsync() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 25));
  });
}

test("row 3464: useComposerAttachments registers image-preview-editor composer target, attaches exported PNG, respects disabled/unfocused, and cleans up on scope change/unmount", async () => {
  useComposerAttachmentUploadStore.setState({ scopes: {} });
  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.append(container);
  const root: Root = createRoot(container);

  try {
    // 1. Disabled composer must NOT register a target.
    await act(async () => {
      root.render(
        wrapProviders(
          <ComposerAttachmentsProbe workspacePath="/repo/app" scopeId="task-1" disabled={true} />,
        ),
      );
    });
    assert.equal(captureImageComposerTarget(), null);

    // 2. Unfocused / background composer must NOT register a target.
    await act(async () => {
      root.render(
        wrapProviders(
          <ComposerAttachmentsProbe
            workspacePath="/repo/app"
            scopeId="task-1"
            disabled={false}
            listenAddToChatEvents={false}
          />,
        ),
      );
    });
    assert.equal(captureImageComposerTarget(), null);

    // 3. Active editable composer registers and accepts the exported annotated PNG.
    await act(async () => {
      root.render(
        wrapProviders(
          <ComposerAttachmentsProbe
            workspacePath="/repo/app"
            scopeId="task-1"
            disabled={false}
            listenAddToChatEvents={true}
          />,
        ),
      );
    });
    const target = captureImageComposerTarget();
    assert.ok(target, "active editable composer must register an image composer target");

    const annotatedFile = makeAnnotatedPng("screenshot-redacted.png");
    await act(async () => {
      assert.equal(target.append(annotatedFile), true);
    });
    await flushAsync();

    const attachedEl = container.querySelector('[data-testid="attached-screenshot-redacted.png"]');
    assert.ok(attachedEl, "annotated PNG must be appended into the composer attachment list");
    assert.equal(attachedEl.textContent, `screenshot-redacted.png:${MINIMAL_PNG_BYTES.byteLength}`);

    const stored = useComposerAttachmentUploadStore.getState().scopes["/repo/app\u0000task-1"] ?? [];
    assert.equal(stored.length, 1);
    assert.equal(stored[0]?.file, annotatedFile);

    // 4. Switching tasks invalidates previously captured handles so late exports cannot leak across tasks.
    const capturedBeforeSwitch = captureImageComposerTarget();
    assert.ok(capturedBeforeSwitch);
    await act(async () => {
      root.render(
        wrapProviders(
          <ComposerAttachmentsProbe
            workspacePath="/repo/app"
            scopeId="task-2"
            disabled={false}
            listenAddToChatEvents={true}
          />,
        ),
      );
    });
    assert.equal(
      capturedBeforeSwitch.append(makeAnnotatedPng("stale-task1.png")),
      false,
      "captured handle from previous task must be invalidated after switching tasks",
    );
    assert.equal(
      (useComposerAttachmentUploadStore.getState().scopes["/repo/app\u0000task-2"] ?? []).length,
      0,
    );

    // 5. Enforces MAX_CHAT_ATTACHMENTS capacity limit synchronously on append.
    const task2Target = captureImageComposerTarget();
    assert.ok(task2Target);
    for (let i = 0; i < MAX_CHAT_ATTACHMENTS; i += 1) {
      await act(async () => {
        assert.equal(task2Target.append(makeAnnotatedPng(`img-${i}.png`)), true);
        await new Promise((resolve) => setTimeout(resolve, 15));
      });
    }
    await flushAsync();
    assert.equal(
      (useComposerAttachmentUploadStore.getState().scopes["/repo/app\u0000task-2"] ?? []).length,
      MAX_CHAT_ATTACHMENTS,
    );
    await act(async () => {
      assert.equal(
        task2Target.append(makeAnnotatedPng("overflow.png")),
        false,
        "append must return false when composer is already at MAX_CHAT_ATTACHMENTS",
      );
    });

    // 6. Editing an image already in the draft replaces it, even when the draft is full, so the
    // unredacted original never travels with its redacted copy. A foreign image is still refused.
    const full = useComposerAttachmentUploadStore.getState().scopes["/repo/app\u0000task-2"] ?? [];
    const original = full[0];
    assert.ok(original?.objectUrl, "draft image must expose the preview URL the editor opens");
    const redacted = makeAnnotatedPng("img-0-redacted.png");
    await act(async () => {
      assert.equal(task2Target.append(makeAnnotatedPng("foreign.png"), "blob:not-in-this-draft"), false);
      assert.equal(task2Target.append(redacted, original.objectUrl), true);
    });
    await flushAsync();
    const replaced = useComposerAttachmentUploadStore.getState().scopes["/repo/app\u0000task-2"] ?? [];
    assert.equal(replaced.length, MAX_CHAT_ATTACHMENTS);
    assert.equal(replaced.some((item) => item.id === original.id || item.file === original.file), false);
    assert.equal(replaced.filter((item) => item.file === redacted).length, 1);

    // 7. Unmounting removes listener and invalidates any captured handle.
    await act(async () => {
      root.unmount();
    });
    assert.equal(captureImageComposerTarget(), null);
    assert.equal(task2Target.append(makeAnnotatedPng("after-unmount.png")), false);
  } finally {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    useComposerAttachmentUploadStore.setState({ scopes: {} });
  }
});
