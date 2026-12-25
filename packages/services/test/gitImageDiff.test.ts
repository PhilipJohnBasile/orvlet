// specs/review-and-diff.md "Image diff": both versions of changed images from real temporary
// repositories. Run: pnpm exec tsx --test packages/services/test/gitImageDiff.test.ts
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { promisify } from "node:util";
import { detectImageMimeType, isImageDiffPath } from "@orvlet/shared";
import { createGitImageDiffReader } from "../src/git/gitImageDiff.js";

const execFileAsync = promisify(execFile);
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "T",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "T",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
};
// 1×1 PNGs (red and blue) and two SVG versions.
const RED_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==",
  "base64",
);
const BLUE_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPj/HwADBwIAMCbHYQAAAABJRU5ErkJggg==",
  "base64",
);
const SVG_A = '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10" fill="red"/></svg>\n';
const SVG_B = '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><circle r="5" cx="5" cy="5"/></svg>\n';
let repo = "";

async function git(...args: string[]): Promise<void> {
  await execFileAsync("git", args, { cwd: repo, env: GIT_ENV });
}

before(async () => {
  repo = await mkdtemp(join(tmpdir(), "orvlet-image-diff-"));
  await git("init", "-q", "-b", "main");
  await writeFile(join(repo, "logo.png"), RED_PNG);
  await writeFile(join(repo, "icon.svg"), SVG_A);
  await writeFile(join(repo, "gone.png"), RED_PNG);
  await writeFile(join(repo, "fake.png"), "not really a png");
  await git("add", ".");
  await git("commit", "-q", "-m", "initial");
});

after(async () => {
  await rm(repo, { recursive: true, force: true });
});

test("image path and signature detection", () => {
  assert.ok(isImageDiffPath("a/b/Logo.PNG"));
  assert.ok(isImageDiffPath("icon.svg"));
  assert.ok(isImageDiffPath("photo.jpeg") && isImageDiffPath("x.webp") && isImageDiffPath("x.gif"));
  assert.equal(isImageDiffPath("notes.txt"), false);
  assert.equal(detectImageMimeType(RED_PNG, "x.png"), "image/png");
  assert.equal(detectImageMimeType(Buffer.from([0xff, 0xd8, 0xff, 0xe0]), "x.jpg"), "image/jpeg");
  assert.equal(detectImageMimeType(Buffer.from("GIF89a"), "x.gif"), "image/gif");
  assert.equal(detectImageMimeType(Buffer.from("RIFF\0\0\0\0WEBPVP8 "), "x.webp"), "image/webp");
  assert.equal(detectImageMimeType(Buffer.from(SVG_A), "x.svg"), "image/svg+xml");
  assert.equal(detectImageMimeType(Buffer.from(SVG_A), "x.txt"), null, "SVG only for .svg paths");
  assert.equal(detectImageMimeType(Buffer.from("hello"), "x.png"), null);
});

test("unstaged, staged, added and deleted images", async () => {
  const reader = createGitImageDiffReader();
  await writeFile(join(repo, "logo.png"), BLUE_PNG);
  const unstaged = await reader.getImageDiff({ workspacePath: repo, path: join(repo, "logo.png"), sourceId: "unstaged" });
  assert.equal(unstaged.before?.kind, "image");
  assert.equal(unstaged.after?.kind, "image");
  if (unstaged.before?.kind === "image" && unstaged.after?.kind === "image") {
    assert.equal(unstaged.before.base64, RED_PNG.toString("base64"));
    assert.equal(unstaged.after.base64, BLUE_PNG.toString("base64"));
    assert.equal(unstaged.after.mimeType, "image/png");
  }

  await writeFile(join(repo, "icon.svg"), SVG_B);
  await git("add", "icon.svg");
  const staged = await reader.getImageDiff({ workspacePath: repo, path: "icon.svg", sourceId: "staged" });
  assert.equal(staged.before?.kind === "image" && Buffer.from(staged.before.base64, "base64").toString(), SVG_A);
  assert.equal(staged.after?.kind === "image" && Buffer.from(staged.after.base64, "base64").toString(), SVG_B);
  assert.equal(staged.after?.kind === "image" && staged.after.mimeType, "image/svg+xml");

  await writeFile(join(repo, "new.png"), BLUE_PNG);
  const added = await reader.getImageDiff({ workspacePath: repo, path: "new.png", sourceId: "unstaged" });
  assert.equal(added.before, null);
  assert.equal(added.after?.kind, "image");

  await unlink(join(repo, "gone.png"));
  const deleted = await reader.getImageDiff({ workspacePath: repo, path: "gone.png", sourceId: "unstaged" });
  assert.equal(deleted.before?.kind, "image");
  assert.equal(deleted.after, null);

  const fake = await reader.getImageDiff({ workspacePath: repo, path: "fake.png", sourceId: "unstaged" });
  assert.equal(fake.before?.kind, "not-image");
});

test("each side is capped", async () => {
  const reader = createGitImageDiffReader({ maxBytes: 40 });
  const result = await reader.getImageDiff({ workspacePath: repo, path: "logo.png", sourceId: "unstaged" });
  assert.equal(result.before?.kind, "too-large");
  assert.equal(result.after?.kind, "too-large");
});

test("outside a repository and outside the workspace", async () => {
  const reader = createGitImageDiffReader();
  const outside = await mkdtemp(join(tmpdir(), "orvlet-image-diff-none-"));
  try {
    const notRepo = await reader.getImageDiff({ workspacePath: outside, path: "x.png", sourceId: "unstaged" });
    assert.match(notRepo.error ?? "", /not inside a Git repository/);
    const escape = await reader.getImageDiff({ workspacePath: repo, path: "/etc/hosts", sourceId: "unstaged" });
    assert.match(escape.error ?? "", /outside the repository/);
  } finally {
    await rm(outside, { recursive: true, force: true });
  }
});
