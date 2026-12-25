import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import { readToolEntry } from "../src/tool/handlers/read.ts";
import { writeToolEntry } from "../src/tool/handlers/write.ts";
import type { ToolExecutionContext } from "../src/tool/types.ts";

test("Write handler checks sequence-owned bytes even when its ordinary Read is fresh", async () => {
  const directory = await mkdtemp(join(tmpdir(), "row2098-write-fence-"));
  const fs = new NodeFileSystemAdapter(), path = join(directory, "goal-and-requirements.md");
  let checked = false;
  const context = { fileSystemPort: fs, workingDirectory: directory, workspaceRoot: directory,
    sessionId: "row2098", abortSignal: new AbortController().signal, readFileState: new Map(),
    verifyReadContent(actualPath: string, bytes: string) {
      checked = true; assert.equal(actualPath, path); assert.equal(bytes, "external change");
      throw new Error("Project interview: changed checkpoint bytes");
    },
  } as unknown as ToolExecutionContext;
  try {
    await fs.writeTextFile({ path, content: "external change", atomic: true });
    await readToolEntry.handler({ file_path: "goal-and-requirements.md" }, context);
    await assert.rejects(writeToolEntry.handler({ file_path: "goal-and-requirements.md", content: "overwrite" }, context), /checkpoint bytes/);
    assert.equal(checked, true);
    assert.equal((await fs.readTextFile({ path })).content, "external change");
  } finally { await rm(directory, { recursive: true, force: true }); }
});


test("malformed research Write explains no save and the raw frontmatter repair", async () => {
  const { ProjectInterviewGuard } = await import("../src/project-interview/guard.js");
  const saved = "---\nid: fixture\ntype: goal-and-requirements\nstatus: draft\ntitle: Fixture\n---\n\n## Overview\nSaved draft.\n";
  const guard = new ProjectInterviewGuard("turn", "/fixture", async () => saved);
  const state = { ...guard.snapshot(), writingSkillLoaded: true, stage: "research" as const, specId: "fixture", saved };
  await guard.restore(state);
  await assert.rejects(guard.check("Write", { file_path: "goal-and-requirements.md", content: "###\n" + saved }), /No bytes were saved.*start with --- on the first line/u);
  assert.equal(guard.stage, "research");
  assert.equal(guard.snapshot().saved, saved);
});
