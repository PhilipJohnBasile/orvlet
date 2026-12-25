// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/image-path-model-context.test.ts
// Row 1875: an attached local image and a generated image carry their saved file path into the model
// context so a follow-up edit can name the exact file.
import assert from "node:assert/strict";
import test from "node:test";
import { projectMessagesWithMediaAttachmentPaths } from "../src/runtime/helpers/media-attachment-path.ts";
import { formatGenerateImageModelContent } from "../src/tool/handlers/generate-image.ts";

test("an attached local image gets a source-path line in the user message", async () => {
  const messages = [
    {
      role: "user" as const,
      content: [
        { type: "text" as const, text: "make the sky darker" },
        { type: "image" as const, mediaType: "image/png", dataUrl: "data:image/png;base64,AAAA", source: { id: "a", kind: "local_file" as const, path: "/work/photo.png", mimeType: "image/png" } },
      ],
    },
  ];
  const projected = await projectMessagesWithMediaAttachmentPaths(messages as never, undefined);
  const content = projected[0]!.content as Array<{ type: string; text?: string }>;
  assert.equal(content.at(-1)?.text, "[Image: source: /work/photo.png]");
});

test("a pasted image stored as an artifact gets its materialized path", async () => {
  const messages = [
    {
      role: "user" as const,
      content: [{ type: "image" as const, mediaType: "image/png", dataUrl: "data:image/png;base64,AAAA", source: { id: "a", kind: "inline" as const, uri: "orvlet-artifact://s/1", mimeType: "image/png" } }],
    },
  ];
  const store = { ensureMediaAttachmentPath: async () => ({ status: "ok", path: "/store/1.png" }) };
  const projected = await projectMessagesWithMediaAttachmentPaths(messages as never, store as never);
  const content = projected[0]!.content as Array<{ type: string; text?: string }>;
  assert.equal(content.at(-1)?.text, "[Image: source: /store/1.png; artifact: orvlet-artifact://s/1]");
});

test("a generated image result names its saved path for follow-up edits", () => {
  const text = formatGenerateImageModelContent({ status: "success", filePath: "art/cat.png", absolutePath: "/work/art/cat.png", width: 512, height: 512 });
  assert.match(text, /art\/cat\.png \(\/work\/art\/cat\.png\)/);
  assert.match(text, /source_path/);
});
