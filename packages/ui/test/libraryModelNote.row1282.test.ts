// The Library row note for non-chat models (embedding, image, ControlNet), split from LibraryTab.
import assert from "node:assert/strict";
import test from "node:test";
import { nonChatModelNote } from "../src/settings/model-library/libraryModelNote.js";

const unused = { usedForEmbeddings: false, usedForImages: false };

test("a ControlNet row says where it is used", () => {
  assert.equal(
    nonChatModelNote({ kind: "image-control", readiness: "canny ControlNet for Stable Diffusion 1.x (safetensors)." }, unused),
    "canny ControlNet for Stable Diffusion 1.x (safetensors). Use it from the Images tab or the GenerateImage tool with a control image.",
  );
});

test("embedding and image rows depend on whether the model is in use", () => {
  assert.equal(nonChatModelNote({ kind: "embedding", readiness: "x" }, unused), "Embedding model (used for search, not chat).");
  assert.match(nonChatModelNote({ kind: "embedding", readiness: "x" }, { ...unused, usedForEmbeddings: true })!, /serves it for embeddings/u);
  assert.equal(nonChatModelNote({ kind: "image", readiness: "SD." }, unused), "SD. Choose Use for images to generate with it.");
  assert.match(nonChatModelNote({ kind: "image", readiness: "SD." }, { ...unused, usedForImages: true })!, /generates images with it/u);
  assert.equal(nonChatModelNote({ kind: "unsupported", readiness: "Ready." }, unused), "Ready.");
});
