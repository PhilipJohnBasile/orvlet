import "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { TestProviders } from "./providerTestHarness.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import enUS from "../src/i18n/locales/en-US.js";
import { useProviderModelDraft } from "../src/settings/model-provider-section/useProviderModelDraft.js";
import { reloadProviderSettingsSnapshot } from "../src/lib/providerSettingsSnapshot.js";
import { serializeChatComposerAttachment } from "../src/lib/chatAttachments.js";
import { useComposerAttachments } from "../src/v4/composer/useComposerAttachments.js";

test("the send warning asks the user to check for a prior submission", () => {
  assert.equal(
    enUS["chat.error.sendFailed"],
    "Orvlet couldn't confirm delivery. Check the task before sending again.",
  );
});

test("disconnected provider settings identify what is unavailable", async () => {
  await assert.rejects(reloadProviderSettingsSnapshot(), {
    message: "Provider settings are not connected yet.",
  });
});

test("an incomplete model ID cannot be saved as resolved settings", async (t) => {
  const root = createRoot(document.createElement("div"));
  t.after(async () => {
    await act(async () => root.unmount());
  });
  let draft!: ReturnType<typeof useProviderModelDraft>;
  function Probe() {
    draft = useProviderModelDraft({
      open: true,
      scopeKey: "fixture",
      model: {
        kind: "candidate",
        modelId: "synthetic-model",
        builtin: false,
        personalConfig: {},
        config: {},
        hasPersonalConfig: false,
        executable: true,
        selectable: true,
      },
      resolve: async () => {
        throw new Error("An empty ID must not reach the resolver.");
      },
    });
    return null;
  }
  await act(async () => root.render(<Probe />));
  await act(async () => draft.change({ idValue: "" }));
  await act(async () => {
    await assert.rejects(draft.commit(), {
      message: "Orvlet could not load the recommended settings for this model. Check the model ID.",
    });
  });
});

const unreadable = "This attachment has no readable content. Choose the file again.";

test("a missing inline image reports the same content error as an empty upload", async () => {
  await assert.rejects(
    serializeChatComposerAttachment({
      id: "image",
      filename: "image.png",
      mimeType: "image/png",
      sizeBytes: 42,
    }),
    { message: unreadable },
  );
});

test("unreadable content never retries, including older errors, while a transient upload retries once", async (t) => {
  const root = createRoot(document.createElement("div"));
  t.after(async () => {
    await act(async () => root.unmount());
  });
  const attempts: string[] = [];
  let composer!: ReturnType<typeof useComposerAttachments>;
  function Probe() {
    composer = useComposerAttachments({
      scopeId: "test-attachments",
      workspacePath: "/synthetic",
      attachmentSessionId: "fixture",
      attachmentPut: async ({ fileName }) => {
        attempts.push(fileName);
        if (fileName === "legacy.txt") throw new Error("Lack of readable content");
        if (fileName === "current.txt") throw new Error(unreadable);
        throw new Error("Temporary transfer interruption");
      },
    });
    return null;
  }
  await act(async () =>
    root.render(
      <OrvletIntlProvider>
        <TestProviders>
          <Probe />
        </TestProviders>
      </OrvletIntlProvider>,
    ),
  );
  await act(async () =>
    composer.addAttachmentFiles([
      new File(["bytes"], "opaque.bin", { type: "application/octet-stream" }),
      ...["legacy.txt", "current.txt", "transient.txt"].map(
        (name) => new File(["text"], name, { type: "text/plain" }),
      ),
    ]),
  );
  const deadline = Date.now() + 3000;
  while (
    Date.now() < deadline &&
    (composer.attachments.length !== 4 ||
      composer.attachments.some((a) => a.uploadStatus !== "failed"))
  ) {
    await act(async () => new Promise<void>((resolve) => setTimeout(resolve, 25)));
  }
  const status = (name: string) => composer.attachments.find((item) => item.filename === name)!;
  assert.deepEqual(attempts.sort(), [
    "current.txt",
    "legacy.txt",
    "transient.txt",
    "transient.txt",
  ]);
  assert.equal(status("opaque.bin").uploadError, unreadable);
  for (const name of ["legacy.txt", "current.txt", "opaque.bin"]) {
    assert.equal(status(name).uploadErrorKind, "permanent");
    assert.equal(status(name).autoRetryCount, 0);
  }
  assert.equal(status("transient.txt").uploadErrorKind, "transient");
  assert.equal(status("transient.txt").autoRetryCount, 1);
  assert.equal(await composer.prepareForSend(), null);
});
