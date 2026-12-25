// Run with: pnpm exec tsx --test packages/ui/test/composerImageNotice.row2587.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { composerImageNotice } from "../src/v4/composer/composerImageNotice.ts";

const image = { mimeType: "image/png", filename: "a.png" } as never;
const file = { mimeType: "text/plain", filename: "a.txt" } as never;
const view = (supportsImage: boolean | undefined) => ({ providers: [{ providerId: "p", models: [{ modelId: "m", config: { properties: { inputFormat: supportsImage === undefined ? undefined : { supportsImage } } } }] }] }) as never;
const base = { provider: "p", model: "m" };

test("row 2587: the note appears only for an image and a model whose settings say it takes no images", () => {
  assert.match(composerImageNotice({ ...base, attachments: [image], view: view(false) }) ?? "", /^m does not accept images\. The attached image will not be seen by it/u);
  assert.match(composerImageNotice({ ...base, attachments: [image, image], view: view(false) }) ?? "", /The 2 attached images will not be seen by it: a local vision model describes them/u);
  assert.equal(composerImageNotice({ ...base, attachments: [file], view: view(false) }), null, "no image, no note");
  assert.equal(composerImageNotice({ ...base, attachments: [image], view: view(true) }), null, "an image-capable model");
  assert.equal(composerImageNotice({ ...base, attachments: [image], view: view(undefined) }), null, "an unknown capability is not accused");
  assert.equal(composerImageNotice({ ...base, attachments: [image], view: null }), null);
  assert.equal(composerImageNotice({ provider: "p", model: "other", attachments: [image], view: view(false) }), null, "a model not in the view");
});
