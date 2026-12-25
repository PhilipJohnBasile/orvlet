// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/attachmentChipLabels.test.tsx
// specs/conversation-actions.md, "Attachment chip labels".
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import type { IPlatformService } from "@orvlet/shared";

Object.assign(globalThis, { React });
// The composer imports bundled image assets; resolve them to their URL like the renderer bundle.
registerHooks({
  load(url, context, nextLoad) {
    if (/\.(png|jpe?g|gif|webp|svg|mp3|wav)(\?.*)?$/u.test(url)) {
      return { format: "module", source: `export default ${JSON.stringify(url)};`, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

const { attachmentTypeLabel, composerAttachmentShowsThumbnail, sentMediaTileTitle } =
  await import("../src/lib/attachmentChipLabels.js");

test("only images and videos the composer holds as bytes are thumbnail tiles", () => {
  assert.equal(
    composerAttachmentShowsThumbnail({ mimeType: "image/png", objectUrl: "blob:pasted" }),
    true,
  );
  assert.equal(
    composerAttachmentShowsThumbnail({ mimeType: "video/mp4", objectUrl: "blob:dropped" }),
    true,
  );
  // Attached by path (file picker, Add to chat, Finder, restored draft): no bytes, no thumbnail.
  assert.equal(composerAttachmentShowsThumbnail({ mimeType: "image/png" }), false);
  assert.equal(composerAttachmentShowsThumbnail({ mimeType: "video/quicktime" }), false);
  // Other files are never tiles, even with an object URL.
  assert.equal(
    composerAttachmentShowsThumbnail({ mimeType: "application/pdf", objectUrl: "blob:pdf" }),
    false,
  );
});

test("the type line is the extension, then the MIME subtype", () => {
  assert.equal(attachmentTypeLabel("diagram.png", "image/png"), "PNG");
  assert.equal(attachmentTypeLabel("/Users/someone/Shots/Screen Shot.jpeg", "image/jpeg"), "JPEG");
  assert.equal(attachmentTypeLabel("scan", "image/webp"), "WEBP");
  assert.equal(attachmentTypeLabel(".hidden", "image/gif"), "GIF");
});

test("sent tiles are named by their file and say when they cannot be previewed", () => {
  assert.equal(sentMediaTileTitle("diagram.png"), "diagram.png");
  assert.equal(
    sentMediaTileTitle("diagram.png", "This image is no longer available to preview."),
    "diagram.png — This image is no longer available to preview.",
  );
});

test("an image attached by path shows a labeled chip with its file name and type", async (t) => {
  const { ConversationComposer } = await import("../src/v4/ConversationComposer.js");
  const { ServiceProvider } = await import("../src/hooks/useServices.js");
  const { PlatformProvider } = await import("../src/hooks/usePlatform.js");
  const { TabStoreProvider } = await import("../src/store/TabStoreProvider.js");
  const { TooltipProvider } = await import("../src/components/ui/tooltip.js");
  const { OrvletIntlProvider } = await import("../src/i18n/IntlProvider.js");
  const { requestPathsAddToChat } = await import("../src/lib/pathsAddToChat.js");
  const services = {
    settingService: { get: async () => ({}), update: async () => ({}) },
    broadcastService: { send: async () => {}, onMessage: () => ({ dispose() {} }) },
    clientConfigService: { getSnapshot: async () => ({ pluginStoreOrder: null }) },
    orvletAgentService: {},
    systemService: {},
    credentialService: {},
    // The composer Skills button (row 2082) watches the skill folders only when the skills service can list roots.
    skillsService: {},
  } as unknown as IServiceAccessor;
  const workspacePath = "/synthetic/project";
  const props = {
    snapshot: null,
    draftMode: true,
    workspacePath,
    composerDraft: { text: "", updatedAt: 1 },
    updateComposerContent() {},
    replaceComposerDraft() {},
    autoFocusEnabled: false,
    attachmentPut: async () => {
      throw new Error("No upload expected");
    },
    onStop() {},
    onSelectModel() {},
    onSelectThought() {},
    onSwitchMode() {},
    onSendText: async () => "blocked" as const,
  };
  const container = testDom.window.document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  t.after(async () => {
    await act(async () => root.unmount());
    container.remove();
  });
  await act(async () =>
    root.render(
      <OrvletIntlProvider>
        <PlatformProvider platform={{} as IPlatformService}>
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

  let taken = false;
  await act(async () => {
    taken = requestPathsAddToChat({
      paths: [`${workspacePath}/assets/diagram.png`],
      workspaceKey: workspacePath,
    });
  });
  assert.equal(taken, true, "the new-task composer takes the path");

  const chip = container.querySelector<HTMLElement>('[data-composer-attachment-kind="image"]');
  assert.ok(chip, "the path image has a chip");
  const name = [...chip.querySelectorAll<HTMLElement>("span")].find(
    (span) => span.textContent === "diagram.png",
  );
  assert.ok(name, "the chip shows the file name");
  assert.equal(name.title, "diagram.png");
  assert.ok(
    [...chip.querySelectorAll("span")].some((span) => span.textContent === "PNG"),
    "the chip shows the type",
  );
  assert.ok(!chip.className.includes("size-12"), "not the unnamed 48 px icon square");
});
