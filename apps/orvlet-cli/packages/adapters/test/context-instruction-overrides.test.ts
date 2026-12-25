// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/context-instruction-overrides.test.ts
// Instruction controls in the context adapter (specs/instruction-controls.md): AGENTS.override.md
// takes the place of the AGENTS.md in its folder (root, subfolder, the user file and nested files
// found later), and files over the size limits are cut with their limit recorded or named as not
// loaded.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { NodeContextSourceAdapter } from "../src/context/index.ts";

async function makeTree(files: Record<string, string>, withGit = true): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-override-")));
  if (withGit) await mkdir(join(root, ".git"));
  for (const [path, content] of Object.entries(files)) {
    await mkdir(join(root, path, ".."), { recursive: true });
    await writeFile(join(root, path), content);
  }
  return root;
}

async function instructions(cwd: string, home: string) {
  return new NodeContextSourceAdapter({ env: { HOME: home } }).resolveContextSources({
    workingDirectory: cwd,
    envInfo: { cwd, platform: "test", shell: "sh", osVersion: "test", nodeVersion: "test" },
    userInstructions: { workingDirectory: cwd },
    projectContext: { type: "unknown" },
  });
}

test("AGENTS.override.md replaces the AGENTS.md of its folder, per folder", async () => {
  const root = await makeTree({
    "AGENTS.md": "root shared rules",
    "AGENTS.override.md": "root local override",
    "pkg/AGENTS.md": "package rules",
    "pkg/src/x.ts": "",
  });
  const home = await makeTree({ ".orvlet/AGENTS.md": "user rules", ".orvlet/AGENTS.override.md": "user override" }, false);
  try {
    const snapshot = await instructions(join(root, "pkg/src"), home);
    const sources = snapshot.userInstructions?.sources ?? [];
    assert.deepEqual(
      sources.map((source) => [source.scope, source.fileName, source.content]),
      [
        ["user", "AGENTS.override.md", "user override"],
        ["workspace", "AGENTS.override.md", "root local override"],
        ["workspace", "AGENTS.md", "package rules"],
      ],
    );
    assert.doesNotMatch(snapshot.userInstructions?.content ?? "", /root shared rules|user rules/u);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
  }
});

test("an instruction file that links out of the repository is not followed at task start", async () => {
  // A cloned repository can ship `AGENTS.override.md -> ../../.aws/credentials`; its target must
  // never reach the prompt. A link inside the repository still works, and the next name is used.
  const outside = await makeTree({ "secret.txt": "AWS_SECRET_ACCESS_KEY=outside-secret" }, false);
  const root = await makeTree({ "AGENTS.md": "root rules", "docs/agents.md": "linked rules", "pkg/x.ts": "" });
  const noGit = await makeTree({ "AGENTS.md": "unused" }, false);
  const home = await makeTree({}, false);
  try {
    await symlink(join(outside, "secret.txt"), join(root, "AGENTS.override.md"));
    await symlink(join(root, "docs/agents.md"), join(root, "pkg/AGENTS.md"));
    const snapshot = await instructions(join(root, "pkg"), home);
    const sources = snapshot.userInstructions?.sources ?? [];
    assert.deepEqual(
      sources.map((source) => [source.fileName, source.content]),
      [
        ["AGENTS.md", "root rules"],
        ["AGENTS.md", "linked rules"],
      ],
    );
    assert.doesNotMatch(snapshot.userInstructions?.content ?? "", /outside-secret/u);

    // Without a repository, the nearest file may not link out of its own folder either.
    await rm(join(noGit, "AGENTS.md"));
    await symlink(join(outside, "secret.txt"), join(noGit, "AGENTS.md"));
    const loose = await instructions(noGit, home);
    assert.doesNotMatch(loose.userInstructions?.content ?? "", /outside-secret/u);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(noGit, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
  }
});

test("a configured priority list still replaces the default one", async () => {
  const root = await makeTree({ "AGENTS.md": "shared", "AGENTS.override.md": "override" });
  const home = await makeTree({}, false);
  try {
    const snapshot = await new NodeContextSourceAdapter({ env: { HOME: home } }).resolveContextSources({
      workingDirectory: root,
      envInfo: { cwd: root, platform: "test", shell: "sh", osVersion: "test", nodeVersion: "test" },
      userInstructions: { workingDirectory: root, priorityFiles: ["AGENTS.md"] },
      projectContext: { type: "unknown" },
    });
    assert.equal(snapshot.userInstructions?.content, "shared");
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
  }
});

test("nested files found later prefer the override too, and skip folders already loaded", async () => {
  const root = await makeTree({
    "AGENTS.md": "root",
    "lib/AGENTS.md": "lib shared",
    "lib/AGENTS.override.md": "lib override",
    "lib/a.ts": "",
  });
  try {
    const found = await new NodeContextSourceAdapter({ env: { HOME: root } }).resolveNestedInstructionFiles({
      touchedPaths: [join(root, "lib/a.ts")],
      workspaceRoot: root,
      loadedPaths: [join(root, "AGENTS.md")],
    });
    assert.deepEqual(
      found.map((file) => [file.filePath, file.content]),
      [[join(root, "lib/AGENTS.override.md"), "lib override"]],
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a file over the per-file limit records its limit; one over the total is named as not loaded", async () => {
  const root = await makeTree({
    "AGENTS.md": "a".repeat(150 * 1024),
    "b/AGENTS.md": "b".repeat(99 * 1024),
    "b/c/AGENTS.md": "c".repeat(10 * 1024),
    "b/c/d/AGENTS.md": "tail",
  });
  const home = await makeTree({}, false);
  try {
    const snapshot = await instructions(join(root, "b/c/d"), home);
    const sources = snapshot.userInstructions?.sources ?? [];
    assert.equal(sources.length, 4);
    assert.equal(sources[0]!.truncated, true);
    assert.equal(sources[0]!.limitBytes, 100 * 1024, "cut at the per-file limit");
    assert.equal(sources[0]!.sizeBytes, 150 * 1024);
    assert.equal(sources[1]!.truncated, false);
    assert.equal(sources[2]!.truncated, true, "the total limit leaves 1 KiB for the third file");
    assert.equal(sources[2]!.limitBytes, 1024);
    assert.equal(sources[3]!.notLoaded, true);
    assert.equal(sources[3]!.bytesRead, 0);
    assert.ok(snapshot.diagnostics.some((diagnostic) => diagnostic.code === "user_instructions_budget"));
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
  }
});

test("a file cut at its limit never ends in a broken character", async () => {
  // "é" is two bytes; the per-file limit falls between them.
  const root = await makeTree({ "AGENTS.md": `${"a".repeat(100 * 1024 - 1)}é and more` });
  const home = await makeTree({}, false);
  try {
    const snapshot = await instructions(root, home);
    const source = snapshot.userInstructions?.sources[0];
    assert.equal(source?.truncated, true);
    assert.doesNotMatch(source?.content ?? "", /�/u);
    assert.ok((source?.bytesRead ?? Infinity) <= 100 * 1024, "stays within the limit");
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
  }
});
