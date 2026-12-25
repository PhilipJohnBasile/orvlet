// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/nested-agents-md.test.ts
// Nested AGENTS.md files (specs/project-knowledge.md): the chain from the repository root to the
// working folder at task start, unchanged output for a single file, the nearest-only fallback
// without a repository root, the total cap, and the lookup for files touched later.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { NodeContextSourceAdapter } from "../src/context/index.ts";

async function makeTree(files: Record<string, string>, withGit = true): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-nested-agents-")));
  if (withGit) await mkdir(join(root, ".git"));
  for (const [path, content] of Object.entries(files)) {
    await mkdir(join(root, path, ".."), { recursive: true });
    await writeFile(join(root, path), content);
  }
  return root;
}

function adapter(home: string): NodeContextSourceAdapter {
  return new NodeContextSourceAdapter({ env: { HOME: home } });
}

async function instructions(root: string, cwd: string, home: string) {
  const snapshot = await adapter(home).resolveContextSources({
    workingDirectory: cwd,
    envInfo: { cwd, platform: "test", shell: "sh", osVersion: "test", nodeVersion: "test" },
    userInstructions: { workingDirectory: cwd },
    projectContext: { type: "unknown" },
  });
  return snapshot;
}

test("loads every AGENTS.md from the repository root down to the working folder, outermost first", async () => {
  const root = await makeTree({
    "AGENTS.md": "root rules",
    "packages/app/AGENTS.md": "app rules",
    "packages/app/src/x.ts": "",
    "packages/other/AGENTS.md": "other rules",
  });
  const home = await makeTree({}, false);
  try {
    const snapshot = await instructions(root, join(root, "packages/app/src"), home);
    const sources = snapshot.userInstructions?.sources ?? [];
    assert.deepEqual(
      sources.map((source) => source.filePath),
      [join(root, "AGENTS.md"), join(root, "packages/app/AGENTS.md")],
    );
    assert.ok(sources.every((source) => source.scope === "workspace"));
    assert.equal(snapshot.userInstructions?.content, "root rules\n\napp rules");
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
  }
});

test("a project with one AGENTS.md produces the same single source as before", async () => {
  const root = await makeTree({ "AGENTS.md": "only rules", "src/a.ts": "" });
  const home = await makeTree({}, false);
  try {
    const snapshot = await instructions(root, join(root, "src"), home);
    assert.equal(snapshot.userInstructions?.sources?.length, 1);
    assert.equal(snapshot.userInstructions?.filePath, join(root, "AGENTS.md"));
    assert.equal(snapshot.userInstructions?.content, "only rules");
    assert.equal(snapshot.userInstructions?.truncated, false);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
  }
});

test("the user's ~/.orvlet/AGENTS.md comes first, then the workspace chain", async () => {
  const root = await makeTree({ "AGENTS.md": "root", "pkg/AGENTS.md": "pkg" });
  const home = await makeTree({ ".orvlet/AGENTS.md": "mine" }, false);
  try {
    const snapshot = await instructions(root, join(root, "pkg"), home);
    assert.deepEqual(
      snapshot.userInstructions?.sources?.map((source) => [source.scope, source.content]),
      [
        ["user", "mine"],
        ["workspace", "root"],
        ["workspace", "pkg"],
      ],
    );
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
  }
});

test("without a repository root only the nearest AGENTS.md is loaded", async () => {
  const root = await makeTree({ "AGENTS.md": "outer", "inner/AGENTS.md": "inner" }, false);
  const home = await makeTree({}, false);
  try {
    const snapshot = await instructions(root, join(root, "inner"), home);
    assert.deepEqual(
      snapshot.userInstructions?.sources?.map((source) => source.content),
      ["inner"],
    );
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
  }
});

test("workspace files share a total cap; later files are cut or left out with a diagnostic", async () => {
  const big = "x".repeat(90 * 1024);
  const root = await makeTree({
    "AGENTS.md": big,
    "a/AGENTS.md": big,
    "a/b/AGENTS.md": big,
    "a/b/c/AGENTS.md": "tail",
  });
  const home = await makeTree({}, false);
  try {
    const snapshot = await instructions(root, join(root, "a/b/c"), home);
    const sources = snapshot.userInstructions?.sources ?? [];
    // The file that no longer fits is named, not dropped (specs/instruction-controls.md).
    assert.equal(sources.length, 4);
    assert.equal(sources[2]!.truncated, true);
    assert.equal(sources[3]!.notLoaded, true);
    assert.equal(sources[3]!.content, "");
    assert.equal(
      sources.reduce((sum, source) => sum + source.bytesRead, 0),
      200 * 1024,
    );
    assert.ok(snapshot.diagnostics.some((diagnostic) => diagnostic.code === "user_instructions_budget"));
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
  }
});

test("nested lookup returns unloaded files between the root and a touched file, outermost first", async () => {
  const root = await makeTree({
    "AGENTS.md": "root",
    "packages/app/AGENTS.md": "app",
    "packages/app/src/deep/AGENTS.md": "deep",
    "packages/app/src/deep/file.ts": "",
    "node_modules/lib/AGENTS.md": "vendored",
    "node_modules/lib/index.js": "",
  });
  try {
    const files = await adapter(root).resolveNestedInstructionFiles({
      touchedPaths: [
        join(root, "packages/app/src/deep/file.ts"),
        join(root, "node_modules/lib/index.js"),
      ],
      workspaceRoot: root,
      loadedPaths: [join(root, "AGENTS.md")],
    });
    assert.deepEqual(
      files.map((file) => [file.filePath, file.directory, file.content]),
      [
        [join(root, "packages/app/AGENTS.md"), join(root, "packages/app"), "app"],
        [join(root, "packages/app/src/deep/AGENTS.md"), join(root, "packages/app/src/deep"), "deep"],
      ],
    );
    const again = await adapter(root).resolveNestedInstructionFiles({
      touchedPaths: [join(root, "packages/app/src/deep/file.ts")],
      workspaceRoot: root,
      loadedPaths: files.map((file) => file.filePath).concat(join(root, "AGENTS.md")),
    });
    assert.deepEqual(again, []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("nested lookup ignores files outside the root and symbolic links that leave it", async () => {
  const root = await makeTree({ "AGENTS.md": "root", "pkg/a.ts": "" });
  const outside = await makeTree({ "AGENTS.md": "outside", "linked/AGENTS.md": "linked" }, false);
  try {
    await symlink(join(outside, "linked/AGENTS.md"), join(root, "pkg/AGENTS.md"));
    const files = await adapter(root).resolveNestedInstructionFiles({
      touchedPaths: [join(root, "pkg/a.ts"), join(outside, "x.ts")],
      workspaceRoot: root,
      loadedPaths: [join(root, "AGENTS.md")],
    });
    assert.deepEqual(files, []);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("nested lookup cuts long files at a line boundary and limits files per call", async () => {
  const long = Array.from({ length: 4000 }, (_, index) => `line ${index}`).join("\n");
  const root = await makeTree({
    "a/AGENTS.md": long,
    "a/b/AGENTS.md": "b",
    "a/b/c/AGENTS.md": "c",
    "a/b/c/d/AGENTS.md": "d",
    "a/b/c/d/f.ts": "",
  });
  try {
    const files = await adapter(root).resolveNestedInstructionFiles({
      touchedPaths: [join(root, "a/b/c/d/f.ts")],
      workspaceRoot: root,
      loadedPaths: [],
      maxChars: 1000,
    });
    assert.equal(files.length, 3);
    assert.equal(files[0]!.truncated, true);
    assert.ok(files[0]!.content.length <= 1000);
    assert.ok(files[0]!.content.endsWith(/line \d+$/u.exec(files[0]!.content)![0]));
    assert.deepEqual(files.slice(1).map((file) => file.content), ["b", "c"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
