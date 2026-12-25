// Run with: pnpm exec tsx --test packages/services/test/outputStyles.test.ts
// Output styles on the Local Host (specs/personalization.md): custom files, per-task choices, the
// runtime-preferences answer and telling an open task. Also the every-turn instructions state.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createOutputStyleService } from "../src/output-styles/outputStyleService.js";
import { createAlwaysInstructionsAccess } from "../src/project-knowledge/alwaysInstructions.js";

async function withHome(run: (home: string) => Promise<void>): Promise<void> {
  const home = await mkdtemp(join(tmpdir(), "orvlet-output-styles-"));
  try {
    await run(home);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

test("custom style files are listed; invalid ones are reported and never used", async () => {
  await withHome(async (home) => {
    const directory = join(home, ".orvlet", "output-styles");
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "reviewer.md"), "---\nname: Reviewer\n---\nRisks first.\n");
    await writeFile(join(directory, "Bad Name.md"), "x");
    await writeFile(join(directory, "notes.txt"), "ignored");
    const service = createOutputStyleService({ homeDir: () => home, readDefaultStyleId: async () => "reviewer" });
    const list = await service.listOutputStyles();
    assert.deepEqual(
      list.styles.map((style) => `${style.id}:${style.source}`),
      ["default:built-in", "concise:built-in", "explanatory:built-in", "learning:built-in", "study:built-in", "reviewer:user"],
    );
    assert.deepEqual(list.invalidFiles.map((file) => file.fileName), ["Bad Name.md"]);
    assert.equal(list.defaultStyleId, "reviewer");
    assert.equal(list.directory, directory);
  });
});

test("a task's choice wins over the default and is told to an open task", async () => {
  await withHome(async (home) => {
    const applied: Array<{ taskId: string; style: string | null }> = [];
    const service = createOutputStyleService({
      homeDir: () => home,
      readDefaultStyleId: async () => "concise",
      applyToOpenTask: async (ref, style) => {
        applied.push({ taskId: ref.taskId, style: style?.name ?? null });
        return { applied: true };
      },
    });
    const ref = { taskId: "task-1", workspacePath: "/p" };
    assert.deepEqual(await service.getTaskOutputStyle(ref), { styleId: null, effectiveStyleId: "concise" });
    assert.equal((await service.resolveForSession("task-1"))?.name, "Concise");
    const set = await service.setTaskOutputStyle({ ...ref, styleId: "learning" });
    assert.deepEqual(set, { styleId: "learning", effectiveStyleId: "learning", appliedToOpenTask: true });
    assert.equal((await service.resolveForSession("task-1"))?.name, "Learning");
    const saved = JSON.parse(await readFile(join(home, ".orvlet", "output-style-selections.json"), "utf8"));
    assert.deepEqual(saved, { version: 1, tasks: { "task-1": "learning" } });
    const cleared = await service.setTaskOutputStyle({ ...ref, styleId: "default" });
    assert.equal(cleared.effectiveStyleId, "default");
    assert.equal(await service.resolveForSession("task-1"), undefined);
    assert.deepEqual(applied, [
      { taskId: "task-1", style: "Learning" },
      { taskId: "task-1", style: null },
    ]);
    await assert.rejects(service.setTaskOutputStyle({ ...ref, styleId: "missing" }), /There is no output style "missing"/u);
    await assert.rejects(
      service.setTaskOutputStyle({ ...ref, workspaceIdentity: "remote:ssh-host:/repo", styleId: "concise" }),
      /local projects only/u,
    );
  });
});

test("an unreadable selections file is not overwritten", async () => {
  await withHome(async (home) => {
    await mkdir(join(home, ".orvlet"), { recursive: true });
    await writeFile(join(home, ".orvlet", "output-style-selections.json"), "{broken");
    const service = createOutputStyleService({ homeDir: () => home, readDefaultStyleId: async () => undefined });
    await assert.rejects(
      service.setTaskOutputStyle({ taskId: "t", workspacePath: "/p", styleId: "concise" }),
      /not valid JSON\. Fix or remove/u,
    );
    assert.equal(await readFile(join(home, ".orvlet", "output-style-selections.json"), "utf8"), "{broken");
  });
});

test("every-turn instructions: user file, project file only when trusted, conflict on save", async () => {
  await withHome(async (home) => {
    const project = join(home, "project");
    await mkdir(join(project, ".orvlet"), { recursive: true });
    const trustPath = join(home, ".orvlet", "cli", "folder-trust.json");
    const access = createAlwaysInstructionsAccess({ homeDir: () => home, folderTrustPath: () => trustPath });
    let view = await access.getAlwaysInstructions({ workspacePath: project });
    assert.equal(view.user.exists, false);
    assert.equal(view.user.applied, false);
    view = await access.saveAlwaysInstructions({ scope: "user", text: "Use metric units.", expectedSha256: null });
    assert.equal(view.user.applied, true);
    assert.equal(await readFile(join(home, ".orvlet", "always-instructions.md"), "utf8"), "Use metric units.");
    await assert.rejects(
      access.saveAlwaysInstructions({ scope: "user", text: "Other", expectedSha256: null }),
      /changed on disk/u,
    );
    await writeFile(join(project, ".orvlet", "always-instructions.md"), "Run pnpm.");
    // A migrated host where the folder is not trusted: the project file is skipped.
    await mkdir(join(home, ".orvlet", "cli"), { recursive: true });
    await writeFile(trustPath, JSON.stringify({ version: 1, migrated: true, folders: {} }));
    view = await access.getAlwaysInstructions({ workspacePath: project });
    assert.equal(view.project?.applied, false);
    assert.equal(view.project?.skippedReason, "This folder is not trusted.");
    await writeFile(
      trustPath,
      JSON.stringify({ version: 1, migrated: true, folders: { [project]: { decision: "trusted", decidedAt: 1, source: "prompt" } } }),
    );
    view = await access.getAlwaysInstructions({ workspacePath: project });
    assert.equal(view.project?.applied, true);
    assert.equal(view.project?.skippedReason, undefined);
    const remote = await access.getAlwaysInstructions({ workspacePath: project, workspaceIdentity: "remote:ssh-box:/project" });
    assert.equal(remote.project, undefined);
  });
});
