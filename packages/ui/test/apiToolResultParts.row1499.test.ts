import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { apiToolResultParts, apiToolResultText } from "../src/api-tools/apiToolApprovals.js";

const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

test("resource links and text resources become sources", async () => {
  const result = {
    content: [
      { type: "text", text: "found" },
      { type: "resource_link", uri: "https://example.com/a", name: "name-a", title: "Title A" },
      { type: "resource_link", uri: "https://example.com/b", name: "name-b" },
      { type: "resource", resource: { uri: "file:///notes.md", text: "hello", mimeType: "text/markdown" } },
    ],
  };
  const parts = await apiToolResultParts(result);
  assert.equal(parts.output, apiToolResultText(result));
  assert.deepEqual(parts.sources, [
    { type: "resource_link", uri: "https://example.com/a", title: "Title A" },
    { type: "resource_link", uri: "https://example.com/b", title: "name-b" },
    { type: "resource", uri: "file:///notes.md", mimeType: "text/markdown" },
  ]);
  assert.deepEqual(parts.artifacts, []);
});

test("images, audio and blob resources become artifacts with the decoded hash and size", async () => {
  const png = Buffer.from([1, 2, 3, 4, 5]);
  const wav = Buffer.from("RIFFxxxx");
  const blob = Buffer.from("binary-file");
  const parts = await apiToolResultParts({
    content: [
      { type: "image", data: png.toString("base64"), mimeType: "image/png" },
      { type: "audio", data: wav.toString("base64"), mimeType: "audio/wav" },
      { type: "resource", resource: { uri: "file:///a.bin", name: "a.bin", blob: blob.toString("base64"), mimeType: "application/octet-stream" } },
    ],
  });
  assert.deepEqual(parts.artifacts, [
    { type: "image", mimeType: "image/png", data: png.toString("base64"), sha256: sha256(png), bytes: 5 },
    { type: "audio", mimeType: "audio/wav", data: wav.toString("base64"), sha256: sha256(wav), bytes: 8 },
    { type: "file", mimeType: "application/octet-stream", data: blob.toString("base64"), uri: "file:///a.bin", name: "a.bin", sha256: sha256(blob), bytes: 11 },
  ]);
  assert.deepEqual(parts.sources, []);
});

test("malformed parts are ignored", async () => {
  const parts = await apiToolResultParts({
    content: [
      null,
      "text",
      { type: "resource_link" },
      { type: "resource_link", uri: "" },
      { type: "image", data: "!!!not base64", mimeType: "image/png" },
      { type: "image", data: "AAEC" },
      { type: "audio", mimeType: "audio/wav" },
      { type: "resource", resource: { text: "no uri" } },
      { type: "resource", resource: { uri: "file:///x", blob: "AAEC" } },
      { type: "resource", resource: { uri: "file:///x" } },
    ],
  });
  assert.deepEqual(parts.sources, []);
  assert.deepEqual(parts.artifacts, []);
  assert.deepEqual(await apiToolResultParts({}), { output: "{}", sources: [], artifacts: [] });
});

test("sources and artifacts are limited to 32 and 16", async () => {
  const content = [
    ...Array.from({ length: 40 }, (_, index) => ({ type: "resource_link", uri: `https://example.com/${index}` })),
    ...Array.from({ length: 20 }, () => ({ type: "image", data: "AAEC", mimeType: "image/png" })),
  ];
  const parts = await apiToolResultParts({ content });
  assert.equal(parts.sources.length, 32);
  assert.equal(parts.artifacts.length, 16);
  assert.equal(parts.sources[31]?.uri, "https://example.com/31");
});
