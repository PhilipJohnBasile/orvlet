// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Unit tests for strict native Finder file-drag path validation (specs/forge-files-worktree-dx.md).
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { validateLocalDragFilePath } from "../src/main/desktopFileDragValidation.js";

const tempDirs: string[] = [];
after(async () => {
  for (const dir of tempDirs) await rm(dir, { recursive: true, force: true });
});

test("validateLocalDragFilePath accepts existing local regular files and refuses invalid/remote/missing paths", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-file-drag-ws3c-"));
  tempDirs.push(dir);
  const filePath = join(dir, "report.csv");
  const subDir = join(dir, "folder");
  const brokenLink = join(dir, "broken.txt");
  await writeFile(filePath, "a,b\n1,2\n");
  await mkdir(subDir);
  await symlink(join(dir, "nonexistent.txt"), brokenLink);

  const valid = await validateLocalDragFilePath(filePath);
  assert.equal(valid.ok, true, valid.ok ? "" : valid.reason);
  if (valid.ok) {
    assert.equal(valid.realPath, await realpath(filePath));
  }

  const refusedInputs: unknown[] = [
    null,
    42,
    "",
    "   ",
    "relative/file.txt",
    join(dir, "..", "report.csv"),
    `${filePath}\0evil`,
    `${filePath}\n`,
    "remote:ssh:devbox:/repo/file.ts",
    "ssh://devbox/repo/file.ts",
    "https://example.com/file.ts",
    `file://${filePath}`,
    join(dir, "does-not-exist.ts"),
    subDir,
    brokenLink,
  ];
  for (const candidate of refusedInputs) {
    const result = await validateLocalDragFilePath(candidate);
    assert.equal(result.ok, false, `expected refusal for ${JSON.stringify(candidate)}`);
  }
});
