import assert from "node:assert/strict";
import test from "node:test";
import {
  WISP2_CARD_URL,
  WISP2_DOWNLOAD_BYTES,
  WISP2_MIN_UNIFIED_MEMORY_BYTES,
  WISP2_PINNED_REVISION,
  WISP2_RECOMMENDED_FREE_DISK_BYTES,
  WISP2_REPOSITORY,
  evaluateWispGate,
  isNonianScaleEngineModel,
  isPinnedWispRevision,
  isWispModelId,
  wispDownloadRequest,
} from "../packages/shared/src/wisp-library.js";

const GIB = 1024 ** 3;
const mac = { platform: "darwin", architecture: "arm64" };

test("Wisp requires Apple Silicon and enough reported memory, and fails closed on missing facts", () => {
  assert.equal(WISP2_MIN_UNIFIED_MEMORY_BYTES, 8 * GIB);
  assert.equal(WISP2_RECOMMENDED_FREE_DISK_BYTES, 2 * GIB);
  assert.equal(evaluateWispGate({ ...mac, memoryTotalBytes: 8 * GIB }).state, "available");
  assert.equal(evaluateWispGate({ ...mac, memoryTotalBytes: 7.5 * GIB }).state, "available");
  const low = evaluateWispGate({ ...mac, memoryTotalBytes: 7.5 * GIB - 1 });
  assert.equal(low.state, "unavailable");
  assert.match("reason" in low ? low.reason : "", /8 GB/u);
  assert.equal(evaluateWispGate({ ...mac, architecture: "x64" }).state, "unavailable");
  assert.equal(evaluateWispGate({ ...mac, platform: "linux", memoryTotalBytes: 16 * GIB }).state, "unavailable");
  for (const memoryTotalBytes of [undefined, 0, -1, Number.NaN, Infinity]) {
    assert.equal(evaluateWispGate({ ...mac, memoryTotalBytes }).state, "unknown");
  }
  assert.equal(evaluateWispGate({ memoryTotalBytes: 16 * GIB }).state, "unknown");
  assert.equal(evaluateWispGate({ platform: "darwin", memoryTotalBytes: 16 * GIB }).state, "unknown");
});

test("the download uses the exact ungated Hugging Face MLX release", () => {
  assert.deepEqual(wispDownloadRequest(), {
    source: "huggingface",
    repository: "philipjohnbasile/Wisp-2-0.8B-MLX-8bit",
    format: "mlx",
    files: [
      "LICENSE", "NOTICE", "config.json", "d2t.npy", "generation_config.json", "merges.txt", "meta.json",
      "model.safetensors", "mtp.safetensors", "mtp_config.json", "special_tokens_map.json", "tokenizer.json",
      "tokenizer_config.json", "vocab.json",
    ],
    revision: "f744fc611e54ba2a4322d53d649a4537e981f90f",
  });
  assert.equal(WISP2_CARD_URL, `https://huggingface.co/${WISP2_REPOSITORY}`);
  assert.equal(WISP2_DOWNLOAD_BYTES, 895_847_085);
  assert.equal(isPinnedWispRevision(wispDownloadRequest()), true);
  assert.equal(isPinnedWispRevision({ repository: WISP2_REPOSITORY, revision: "main" }), false);
  assert.equal(isPinnedWispRevision({ repository: "other/wisp", revision: WISP2_PINNED_REVISION }), false);
});

test("Wisp recognition handles the managed Engine id and delimited aliases", () => {
  for (const id of [WISP2_REPOSITORY, "orvlet/philipjohnbasile--WISP-2-0.8B-MLX-8bit", "wisp", "local_wisp.v2"]) {
    assert.equal(isWispModelId(id), true, id);
  }
  for (const id of ["", "twisp-2", "wisper", "org/wisping"]) assert.equal(isWispModelId(id), false, id);
});

test("Nonian Scale Engine recognition handles UUID folder IDs via repository or path", () => {
  assert.equal(isNonianScaleEngineModel({ id: "library/550e8400-e29b-41d4-a716-446655440000/editor", path: "/models/Nonian-1.0/editor" }), true);
  assert.equal(isNonianScaleEngineModel({ id: "library/nonian-1-0-12345678/editor" }), true);
  assert.equal(isNonianScaleEngineModel({ id: "library/uuid/editor", repository: "Nonian-1.0/editor" }), true);
  assert.equal(isNonianScaleEngineModel({ id: "library/other/editor", path: "/models/other/editor" }), false);
});
