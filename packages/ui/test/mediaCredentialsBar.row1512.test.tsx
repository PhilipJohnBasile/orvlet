// Row 1512 (specs/media-content-credentials.md): the preview bar states presence before any
// verification and never shows a verified badge for a file it has not verified.
// Run (from packages/ui): pnpm exec tsx --test test/mediaCredentialsBar.row1512.test.tsx
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MediaCredentialsBar, base64ToBytes } from "../src/components/MediaCredentialsBar.js";

const fixture = (name: string) =>
  new Uint8Array(readFileSync(new URL(`../../../tests/fixtures/media-credentials/${name}`, import.meta.url)));

test("a signed image shows presence, not validity, until the user verifies", () => {
  const html = renderToStaticMarkup(createElement(MediaCredentialsBar, { bytes: fixture("signed-es256.jpg") }));
  assert.match(html, /data-presence="present"/u);
  assert.match(html, /data-verification="not-run"/u);
  assert.match(html, /Present, not verified/u);
  assert.match(html, /Verify on this Mac/u);
  assert.doesNotMatch(html, /Valid signature/u);
});

test("an edited signed image is not shown as valid before verification", () => {
  const html = renderToStaticMarkup(createElement(MediaCredentialsBar, { bytes: fixture("altered-pixels.jpg") }));
  assert.match(html, /data-verification="not-run"/u);
  assert.doesNotMatch(html, /Valid/u);
});

test("an unsigned image is unknown and the absence is not read as human authorship", () => {
  const html = renderToStaticMarkup(createElement(MediaCredentialsBar, { bytes: fixture("unsigned.png") }));
  assert.match(html, /data-presence="absent"/u);
  assert.match(html, />Unknown</u);
  assert.match(html, /does not show who or what made this file/u);
});

test("audio is not read until the user asks", () => {
  let reads = 0;
  const html = renderToStaticMarkup(
    createElement(MediaCredentialsBar, {
      loadBytes: () => {
        reads += 1;
        return Promise.resolve(fixture("signed-es256.wav"));
      },
    }),
  );
  assert.equal(reads, 0);
  assert.match(html, /data-presence="not-read"/u);
  assert.match(html, /nothing is uploaded/u);
});

test("base64ToBytes round-trips file bytes", () => {
  const bytes = fixture("signed-es256.png");
  assert.deepEqual(base64ToBytes(Buffer.from(bytes).toString("base64")), bytes);
});
