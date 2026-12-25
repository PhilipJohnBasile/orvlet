// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  applyExactPatch,
  llamaInternalHeadersDigest,
  prepareOrvletEngineSwift,
  verifyLlamaInternalHeaders,
} from "../packages/desktop/scripts/prepare-orvlet-engine-swift.mjs";

test("native dependency patch applies exact hunks and refuses changed input", () => {
  const patch = "--- a/f\n+++ b/f\n@@ -1,3 +1,4 @@\n a\n-b\n+B\n+c\n d\n";
  assert.equal(applyExactPatch("a\nb\nd\n", patch), "a\nB\nc\nd\n");
  assert.throws(() => applyExactPatch("a\nchanged\nd\n", patch), /context differs/);
  assert.throws(() => applyExactPatch("a\n", ""), /no hunks/);
});

test("preparation refuses any package outside the repository before resolving or writing", async () => {
  await assert.rejects(prepareOrvletEngineSwift({ packageDirectory: "/private/tmp/not-the-engine" }), /restricted/);
});

test("llama.cpp internal headers other than the pinned revision fail preparation (row 1206 shim)", async () => {
  const source = await mkdtemp(join(tmpdir(), "orvlet-llama-headers-"));
  try {
    await mkdir(join(source, "src"));
    await writeFile(join(source, "src", "llama-kv-cells.h"), "// changed\n");
    assert.match(await llamaInternalHeadersDigest(source), /^[0-9a-f]{64}$/);
    await assert.rejects(verifyLlamaInternalHeaders(source), /differ from the pinned revision/);
    await assert.rejects(verifyLlamaInternalHeaders(join(source, "missing")), /ENOENT/);
  } finally {
    await rm(source, { recursive: true, force: true });
  }
});

test("declared native dependency patches match their original or already-patched checkouts", async (context) => {
  const base = new URL("../packages/desktop/native/orvlet-engine/", import.meta.url);
  const sources = JSON.parse(await readFile(new URL("../../../../third-party/orvlet-engine/sources.json", base), "utf8"));
  const patchedComponents = sources.components.filter((component: { localPatches?: unknown[] }) => component.localPatches?.length);
  assert.ok(patchedComponents.length > 0, "The native dependency source manifest must declare its local patches");

  for (const component of patchedComponents) {
    for (const entry of component.localPatches) {
      const manifest = JSON.parse(await readFile(new URL(entry.manifest, base), "utf8"));
      assert.equal(entry.file, `patches/${manifest.patch}`);
      let source: string;
      try { source = await readFile(new URL(`.build/checkouts/${component.id}/${manifest.file}`, base), "utf8"); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        context.skip("Pinned native Swift checkouts have not been resolved on this host.");
        return;
      }

      const sourceHash = digest(source);
      if (sourceHash === manifest.afterSha256) continue;
      const upgrade = manifest.upgrades?.find((candidate: { beforeSha256: string }) => candidate.beforeSha256 === sourceHash);
      assert.ok(sourceHash === manifest.beforeSha256 || upgrade, `Only exact original or previously qualified patch hashes may upgrade: ${component.id}/${manifest.file}`);
      const patches = upgrade?.patches ?? [{ patch: upgrade?.patch ?? manifest.patch, afterSha256: manifest.afterSha256 }];
      let patched = source;
      for (const step of patches) {
        const patch = await readFile(new URL(`patches/${step.patch}`, base), "utf8");
        patched = applyExactPatch(patched, patch);
        if (step.afterSha256) assert.equal(digest(patched), step.afterSha256, `Intermediate patch output hash differs: ${step.patch}`);
      }
      assert.equal(digest(patched), manifest.afterSha256, `Final patch output hash differs: ${component.id}/${manifest.file}`);
    }
  }
});

const digest = (text: string) => createHash("sha256").update(text).digest("hex");
