// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/file-link-guard.test.ts
// File tools never follow a link out of the workspace (specs/file-tools-symlink-guard.md).
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import {
  FILE_LINK_ESCAPE_RULE_ID,
  PROTECTED_WRITE_RULE_ID,
  resolveFileLinkRefusal,
} from "../src/tool/executor/file-link-guard.ts";

async function withLayout(run: (l: { project: string; sibling: string; home: string }) => Promise<void>) {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-link-guard-")));
  const project = join(base, "workspace");
  const sibling = join(base, "sibling");
  const home = join(base, "home");
  try {
    await mkdir(join(project, "real"), { recursive: true });
    await mkdir(sibling, { recursive: true });
    await mkdir(join(home, ".ssh"), { recursive: true });
    await mkdir(join(home, "Library", "LaunchAgents"), { recursive: true });
    await writeFile(join(sibling, "secret.txt"), "outside\n");
    await writeFile(join(project, "real", "in.txt"), "inside\n");
    await symlink(sibling, join(project, "escape"));
    await symlink(join(project, "real"), join(project, "inlink"));
    await run({ project, sibling, home });
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

function deps(project: string) {
  return {
    fileSystemPort: new NodeFileSystemAdapter(),
    getWorkingDirectory: () => project,
    getWorkspaceRoot: () => project,
  };
}

test("read, write and edit through a link to a sibling folder are refused", async () => {
  await withLayout(async ({ project, home }) => {
    const d = deps(project);
    const calls: Array<[string, unknown]> = [
      ["Read", { file_path: "escape/secret.txt" }],
      ["Write", { file_path: "escape/secret.txt", content: "x" }],
      ["Write", { file_path: "escape/new-file.txt", content: "x" }],
      ["Edit", { file_path: "escape/secret.txt", old_string: "a", new_string: "b" }],
      ["Glob", { path: "escape", pattern: "*" }],
    ];
    for (const [tool, input] of calls) {
      const refusal = await resolveFileLinkRefusal(d, tool, input, home);
      assert.equal(refusal?.ruleId, FILE_LINK_ESCAPE_RULE_ID, `${tool} ${JSON.stringify(input)}`);
      assert.match(refusal!.reason, /path\.linkEscape/);
      assert.doesNotMatch(refusal!.reason, /outside\\n/);
    }
  });
});

test("a link that stays inside the workspace still works", async () => {
  await withLayout(async ({ project, home }) => {
    const d = deps(project);
    assert.equal(await resolveFileLinkRefusal(d, "Read", { file_path: "inlink/in.txt" }, home), undefined);
    assert.equal(await resolveFileLinkRefusal(d, "Write", { file_path: "inlink/new.txt", content: "x" }, home), undefined);
    assert.equal(await resolveFileLinkRefusal(d, "Edit", { file_path: "real/in.txt", old_string: "a", new_string: "b" }, home), undefined);
  });
});

test("home, credential folders and startup locations are never writable", async () => {
  await withLayout(async ({ project, home }) => {
    const d = deps(project);
    for (const path of [home, join(home, ".ssh", "config"), join(home, ".zshrc"), join(home, "Library", "LaunchAgents", "x.plist"), join(home, ".aws", "credentials")]) {
      const refusal = await resolveFileLinkRefusal(d, "Write", { file_path: path, content: "x" }, home);
      assert.equal(refusal?.ruleId, PROTECTED_WRITE_RULE_ID, path);
    }
    // Reading keeps its existing rules; an ordinary file in the home folder is not a protected write.
    assert.equal(await resolveFileLinkRefusal(d, "Read", { file_path: join(home, ".ssh", "config") }, home), undefined);
    assert.equal(await resolveFileLinkRefusal(d, "Write", { file_path: join(home, "notes.txt"), content: "x" }, home), undefined);
  });
});

test("a link inside the workspace that points at a credential folder is refused", async () => {
  await withLayout(async ({ project, home }) => {
    await symlink(join(home, ".ssh"), join(project, "keys"));
    const refusal = await resolveFileLinkRefusal(deps(project), "Write", { file_path: "keys/id_rsa", content: "x" }, home);
    assert.equal(refusal?.ruleId, FILE_LINK_ESCAPE_RULE_ID);
  });
});
