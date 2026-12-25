// SPDX-License-Identifier: Apache-2.0
// Row 3456: verifies `reviewEngineModelUpgrade` refuses Hub revisions carrying incomplete required
// PLE/ngram safetensors tables via `planEditSafeHubRefresh`.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { reviewEngineModelUpgrade } from "../src/main/orvletEngineModelCard.js";

test("reviewEngineModelUpgrade flags incomplete required PLE/ngram table files from Hub details", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-upgrade-review-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const folder = join(dir, "qwen4-local");
  const revisionOld = "1".repeat(40);
  const revisionNew = "2".repeat(40);
  await (await import("node:fs/promises")).mkdir(folder, { recursive: true });
  await writeFile(
    join(folder, ".orvlet-model.json"),
    JSON.stringify({
      repository: "orvlet-test/qwen4",
      revision: revisionOld,
      source: "huggingface",
      format: "mlx",
    }),
    "utf8",
  );

  const supervisor = {
    listModelsIfRunning: async () => [
      {
        id: "orvlet/qwen4-local",
        source: "orvlet",
        repository: "orvlet-test/qwen4",
        format: "mlx",
        path: folder,
      },
    ],
    library: async () => ({
      source: "huggingface",
      id: "orvlet-test/qwen4",
      revision: revisionNew,
      format: "mlx",
      gated: "none",
      license: {
        id: "apache-2.0",
        name: "Apache-2.0",
        category: "permissive",
        summary: "Permissive open-source license.",
        requiresAcceptance: false,
      },
      files: [
        { path: "config.json", size: 120, sha256: "a".repeat(64) },
        { path: "ngram-table.safetensors", size: 0, sha256: null, gitOid: null },
      ],
      totalBytes: 120,
      variants: [],
      capabilities: [],
    }),
  } as never;

  const review = await reviewEngineModelUpgrade(supervisor, "orvlet/qwen4-local");
  assert.match(review.unavailableReason ?? "", /ngram-table\.safetensors/u);
});
