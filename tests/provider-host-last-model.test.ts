// Run with: pnpm exec tsx --test tests/provider-host-last-model.test.ts
// specs/orvlet-engine-last-model-resume-row-2281.md: the keeper's last-model record and the
// content revision it compares before an unattended resume.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  lastModelStillMatches,
  modelRevisionDigest,
  readEngineLastModel,
  writeEngineLastModel,
} from "../packages/shared/src/provider-host/last-model.ts";

async function folder(): Promise<string> {
  return mkdtemp(join(tmpdir(), "orvlet-last-model-"));
}

function sha(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

test("a download record gives a stable revision digest and a changed file gives another", async () => {
  const root = await folder();
  try {
    const model = join(root, "owner--tiny");
    await mkdir(model, { recursive: true });
    const record = (sha256: string) =>
      JSON.stringify({ files: [{ path: "model.safetensors", size: 1, sha256 }], repository: "owner/tiny" });
    await writeFile(join(model, ".orvlet-model.json"), record("a".repeat(64)));
    const first = await modelRevisionDigest(model);
    assert.equal(first, sha(`model.safetensors:${"a".repeat(64)}`));
    assert.equal(await modelRevisionDigest(model), first, "the digest is deterministic");
    await writeFile(join(model, ".orvlet-model.json"), record("b".repeat(64)));
    assert.notEqual(await modelRevisionDigest(model), first);
    // A file without checksums has no pin.
    await writeFile(join(model, ".orvlet-model.json"), JSON.stringify({ files: [{ path: "model.safetensors" }] }));
    assert.equal(await modelRevisionDigest(model), undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the revision store link and a Flint manifest are both recognised", async () => {
  const root = await folder();
  try {
    const models = join(root, "models");
    const digest = "c".repeat(64);
    const revision = join(models, ".revisions", digest);
    await mkdir(revision, { recursive: true });
    await symlink(revision, join(models, "tiny"));
    assert.equal(await modelRevisionDigest(join(models, "tiny")), digest);

    const flint = join(root, "flint");
    await mkdir(flint, { recursive: true });
    await writeFile(join(flint, "flint-int4.json"), '{"checkpoint_files":{}}');
    assert.equal(await modelRevisionDigest(flint), sha('{"checkpoint_files":{}}'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the record is written atomically at 0600 and read back", async () => {
  const root = await folder();
  try {
    const savedAt = 1_800_000_000_000;
    await writeEngineLastModel(root, {
      version: 1,
      modelId: "local/tiny",
      format: "mlx",
      path: "/models/tiny",
      sizeBytes: 123,
      revisionDigest: "d".repeat(64),
      savedAt,
    });
    const record = await readEngineLastModel(root);
    assert.deepEqual(record, {
      version: 1,
      modelId: "local/tiny",
      format: "mlx",
      path: "/models/tiny",
      sizeBytes: 123,
      revisionDigest: "d".repeat(64),
      savedAt,
    });
    assert.equal((await stat(join(root, "last-model.json"))).mode & 0o077, 0, "the record is owner-only");
    assert.equal((await readFile(join(root, "last-model.json"), "utf8")).endsWith("\n"), true);
    // A record without the pinned revision is a match only with a folder that has none.
    assert.equal(lastModelStillMatches(record!, undefined), false);
    assert.equal(lastModelStillMatches(record!, "d".repeat(64)), true);
    assert.equal(lastModelStillMatches({ ...record!, revisionDigest: null }, undefined), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("an unreadable record is ignored and removed", async () => {
  const root = await folder();
  try {
    await writeFile(join(root, "last-model.json"), JSON.stringify({ version: 2, modelId: "x" }));
    assert.equal(await readEngineLastModel(root), undefined);
    await assert.rejects(readFile(join(root, "last-model.json")));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
