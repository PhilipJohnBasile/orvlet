// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/chatMediaAttachmentPreviewDialog.row2392.test.tsx
// Row 2392: the preview dialog plays audio and shows text-like documents.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { ChatMediaAttachmentPreviewDialog } from "../src/ChatMediaAttachmentPreviewDialog.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";

async function render(attachment: { filename: string; mediaType: string; url: string }, fetchImpl?: typeof fetch) {
  const original = globalThis.fetch;
  if (fetchImpl) globalThis.fetch = fetchImpl;
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <OrvletIntlProvider>
        <ChatMediaAttachmentPreviewDialog attachment={attachment} open onOpenChange={() => undefined} />
      </OrvletIntlProvider>,
    ),
  );
  for (let i = 0; i < 20; i++) await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
  return {
    body: testDom.window.document.body,
    done: async () => {
      await act(async () => root.unmount());
      globalThis.fetch = original;
    },
  };
}

test("an audio attachment gets an audio player with its source", async () => {
  const view = await render({ filename: "memo.mp3", mediaType: "audio/mpeg", url: "blob:memo" });
  try {
    const audio = view.body.querySelector("audio[data-attachment-audio-preview]") as HTMLAudioElement | null;
    assert.ok(audio, "audio player present");
    assert.equal(audio.getAttribute("src"), "blob:memo");
    assert.equal(audio.hasAttribute("controls"), true);
    assert.equal(view.body.querySelector("img"), null, "no broken image for audio");
  } finally {
    await view.done();
  }
});

test("a markdown attachment shows its text; a long one says it was cut", async () => {
  const short = await render({ filename: "notes.md", mediaType: "text/markdown", url: "blob:notes" }, (async () => new Response("# Title\nbody")) as typeof fetch);
  try {
    assert.equal(short.body.querySelector("[data-attachment-text-preview]")?.textContent, "# Title\nbody");
  } finally {
    await short.done();
  }
  const long = await render({ filename: "big.txt", mediaType: "text/plain", url: "blob:big" }, (async () => new Response("a".repeat(300 * 1024))) as typeof fetch);
  try {
    assert.equal(long.body.querySelector("[data-attachment-text-preview]")?.textContent?.length, 256 * 1024);
    assert.match(long.body.textContent ?? "", /first 256 KiB/u);
  } finally {
    await long.done();
  }
});

test("a text attachment whose read fails shows the unavailable message", async () => {
  const view = await render({ filename: "gone.txt", mediaType: "text/plain", url: "blob:gone" }, (async () => new Response("no", { status: 404 })) as typeof fetch);
  try {
    assert.ok(view.body.querySelector('[role="alert"]'));
    assert.equal(view.body.querySelector("[data-attachment-text-preview]"), null);
  } finally {
    await view.done();
  }
});
