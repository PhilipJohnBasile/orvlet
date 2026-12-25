// Run with: pnpm exec tsx --test packages/desktop/src/main/training/rawTextTrainingRow2801.test.ts
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readRawTextInput } from "./rawTextTrainingRow2801.js";

test("a raw text folder is copied recursively, skipping symlinks and non-text files, with a stable digest", async () => {
  const dir = await mkdtemp(join(tmpdir(), "raw2801-"));
  try {
    await mkdir(join(dir, "src", "sub"), { recursive: true });
    await writeFile(join(dir, "src", "a.txt"), "alpha");
    await writeFile(join(dir, "src", "sub", "b.md"), "beta");
    await writeFile(join(dir, "src", "image.png"), "binary");
    await writeFile(join(dir, "secret.txt"), "outside");
    await symlink(join(dir, "secret.txt"), join(dir, "src", "link.txt"));
    await writeFile(join(dir, "replay.txt"), "general");
    const input = await readRawTextInput(join(dir, "src"), join(dir, "replay.txt"));
    assert.equal(input.files, 2);
    assert.equal((await readRawTextInput(join(dir, "src"), undefined)).sha256, input.sha256);
    const staged = await input.stage(join(dir, "job", "data"));
    assert.equal(await readFile(join(dir, "job", "data", "sub", "b.md"), "utf8"), "beta");
    await assert.rejects(readFile(join(dir, "job", "data", "link.txt")));
    await assert.rejects(readFile(join(dir, "job", "data", "image.png")));
    assert.equal(staged.replayFile, join(dir, "job", "replay", "replay.txt"));
    assert.equal(await readFile(staged.replayFile!, "utf8"), "general");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("an empty folder, a symlinked source and a missing replay file are refused", async () => {
  const dir = await mkdtemp(join(tmpdir(), "raw2801-"));
  try {
    await mkdir(join(dir, "empty"));
    await assert.rejects(readRawTextInput(join(dir, "empty"), undefined), /holds no text files/u);
    await writeFile(join(dir, "a.txt"), "x");
    await symlink(join(dir, "a.txt"), join(dir, "link.txt"));
    await assert.rejects(readRawTextInput(join(dir, "link.txt"), undefined), /not a text folder or file/u);
    await assert.rejects(readRawTextInput(join(dir, "a.txt"), join(dir, "missing.txt")), /not a replay file/u);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
