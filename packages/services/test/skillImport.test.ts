// Run with: pnpm exec tsx --test packages/services/test/skillImport.test.ts
// Skill import review (specs/skill-import.md, row 2623): folder, zip and URL sources are staged and listed
// with their commands; nothing reaches the skills folder until install.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  findSkillImportCommands,
  normalizeSkillImportPath,
  parseGithubSkillFolderUrl,
  parseHttpsZipUrl,
  singleRootFolder,
} from "@orvlet/shared/skill-import";
import { createSkillImportStore } from "../src/skills/skillImport.js";

const SKILL = "---\nname: demo-skill\ndescription: Demo\n---\n# Demo\n\n```bash\nnpm test\n```\n";

async function sandbox() {
  const dir = await mkdtemp(join(tmpdir(), "skill-import-test-"));
  const home = join(dir, "home");
  await mkdir(home);
  const previous = process.env.HOME;
  process.env.HOME = home;
  return {
    dir,
    home,
    async cleanup() {
      process.env.HOME = previous;
      await rm(dir, { recursive: true, force: true });
    },
  };
}

async function makeSkill(root: string) {
  await mkdir(join(root, "scripts"), { recursive: true });
  await writeFile(join(root, "SKILL.md"), SKILL);
  await writeFile(join(root, "scripts", "run.sh"), "#!/bin/sh\necho hi\n", { mode: 0o755 });
}

test("pure rules: paths, commands and URLs", () => {
  assert.equal(normalizeSkillImportPath("../x"), undefined);
  assert.equal(normalizeSkillImportPath("/abs"), undefined);
  assert.equal(normalizeSkillImportPath("a\\b/./c"), "a/b/c");
  assert.equal(singleRootFolder(["r/SKILL.md", "r/a/b"]), "r");
  assert.equal(singleRootFolder(["SKILL.md"]), undefined);
  const commands = findSkillImportCommands([
    { path: "SKILL.md", executable: false, text: SKILL },
    { path: "scripts/run.sh", executable: true, text: "#!/bin/sh\n" },
  ]);
  assert.deepEqual(commands.map((c) => [c.file, c.reason, c.text]), [
    ["SKILL.md", "shell-fence", "npm test"],
    ["scripts/run.sh", "script-file", "scripts/run.sh"],
  ]);
  assert.deepEqual(parseGithubSkillFolderUrl("https://github.com/o/r/tree/main/skills/x"), {
    archiveUrl: "https://codeload.github.com/o/r/zip/main",
    subpath: "skills/x",
  });
  assert.equal(parseGithubSkillFolderUrl("https://evil.example/o/r/tree/main/x"), undefined);
  assert.equal(parseGithubSkillFolderUrl("http://github.com/o/r/tree/main/x"), undefined);
  assert.ok(parseHttpsZipUrl("https://example.com/a/skill.zip"));
  for (const bad of ["http://example.com/a.zip", "https://127.0.0.1/a.zip", "https://localhost/a.zip", "https://u:p@example.com/a.zip", "https://example.com/a.tar"]) {
    assert.equal(parseHttpsZipUrl(bad), undefined, bad);
  }
});

test("a folder is reviewed first and written only on install", async () => {
  const box = await sandbox();
  try {
    const source = join(box.dir, "src-skill");
    await makeSkill(source);
    const store = createSkillImportStore();
    const review = await store.inspect({ kind: "folder", path: source });
    assert.equal(review.name, "demo-skill");
    assert.deepEqual(review.files.map((f) => f.path).sort(), ["SKILL.md", "scripts/run.sh"]);
    assert.ok(review.commands.some((c) => c.text === "npm test"));
    assert.ok(review.commands.some((c) => c.reason === "script-file"));
    await assert.rejects(stat(join(box.home, ".orvlet/skills")), "inspection writes nothing to the skills folder");
    const { path } = await store.install({ inspectionId: review.inspectionId });
    assert.equal(await readFile(join(path, "SKILL.md"), "utf8"), SKILL);
    const again = await store.inspect({ kind: "folder", path: source });
    assert.equal(again.exists, true);
    await assert.rejects(store.install({ inspectionId: again.inspectionId }), /already exists/u);
    await store.install({ inspectionId: again.inspectionId, replace: true });
    await assert.rejects(store.install({ inspectionId: again.inspectionId }), /no longer available/u);
  } finally {
    await box.cleanup();
  }
});

test("a zip and a GitHub folder URL import through the same review", async () => {
  const box = await sandbox();
  try {
    const source = join(box.dir, "zip-src", "pkg", "skills", "demo");
    await makeSkill(source);
    const zipPath = join(box.dir, "demo.zip");
    execFileSync("zip", ["-qr", zipPath, "pkg"], { cwd: join(box.dir, "zip-src") });
    const store = createSkillImportStore({ fetchZip: async () => Buffer.from(await readFile(zipPath)) });
    const fromUrl = await store.inspect({ kind: "url", url: "https://github.com/o/r/tree/main/skills/demo" });
    // codeload wraps the repository in one folder; here `pkg` plays that role.
    assert.equal(fromUrl.name, "demo-skill");
    const fromHttps = await store.inspect({ kind: "url", url: "https://example.com/dl/demo.zip" }).catch((error: Error) => error);
    assert.ok(fromHttps instanceof Error, "a zip without SKILL.md at its top is refused");
    const flat = join(box.dir, "flat");
    await makeSkill(flat);
    const flatZip = join(box.dir, "flat.zip");
    execFileSync("zip", ["-qr", flatZip, "."], { cwd: flat });
    const fromZip = await store.inspect({ kind: "zip", path: flatZip });
    assert.equal(fromZip.name, "demo-skill");
    await store.discard(fromZip.inspectionId);
    await assert.rejects(store.install({ inspectionId: fromZip.inspectionId }), /no longer available/u);
  } finally {
    await box.cleanup();
  }
});

test("links, missing SKILL.md and bad names are refused", async () => {
  const box = await sandbox();
  try {
    const store = createSkillImportStore();
    const linked = join(box.dir, "linked");
    await makeSkill(linked);
    await symlink("/etc/hosts", join(linked, "hosts"));
    await assert.rejects(store.inspect({ kind: "folder", path: linked }), /symbolic link/u);
    const empty = join(box.dir, "empty");
    await mkdir(empty);
    await assert.rejects(store.inspect({ kind: "folder", path: empty }), /No SKILL\.md/u);
    const bad = join(box.dir, "bad");
    await mkdir(bad);
    await writeFile(join(bad, "SKILL.md"), "---\nname: ../evil\n---\n");
    await assert.rejects(store.inspect({ kind: "folder", path: bad }), /not allowed/u);
    await assert.rejects(store.inspect({ kind: "url", url: "http://example.com/a.zip" }), /GitHub folder URL/u);
  } finally {
    await box.cleanup();
  }
});
