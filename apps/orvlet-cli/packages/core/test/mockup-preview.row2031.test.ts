// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/mockup-preview.row2031.test.ts
// Row 2031 (specs/mockup-preview.md): PreviewMockup checks files in the git-ignored scratch folder on a real
// project and the real file-system adapter; it writes nothing and is read-only, no approval.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { MOCKUP_MAX_BYTES } from "@orvlet/contracts";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import { builtInTools } from "../src/tool/handlers/built-in-tool-entries.ts";
import { checkMockupPath, formatPreviewMockupModelContent, previewMockupToolEntry } from "../src/tool/handlers/mockup-preview.ts";
import { COMPACT_PROFILE_TOOL_NAMES } from "../src/tool/prompt-profile-tools.ts";
import type { ToolExecutionContext } from "../src/tool/types.ts";

const fileSystemPort = new NodeFileSystemAdapter();
const HTML = "<!doctype html><title>x</title><p>mockup</p>";

async function withProject(run: (root: string, base: string) => Promise<void>) {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-mockup-")));
  const root = join(base, "project");
  try {
    await mkdir(join(root, ".orvlet", "mockups"), { recursive: true });
    await run(root, base);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

const call = async (root: string, input: unknown): Promise<Record<string, any>> =>
  (await previewMockupToolEntry.handler(input, {
    toolCallId: "c1",
    traceId: "t1",
    abortSignal: new AbortController().signal,
    workingDirectory: root,
    workspaceRoot: root,
    sessionId: "s",
    fileSystemPort,
  } as unknown as ToolExecutionContext)) as Record<string, any>;

test("row 2031: PreviewMockup is a built-in, read-only tool without approval and is Full-profile only", () => {
  assert.ok(builtInTools.includes(previewMockupToolEntry));
  assert.equal(previewMockupToolEntry.metadata.readOnly, true);
  assert.equal(previewMockupToolEntry.metadata.needsApproval, false);
  assert.equal(previewMockupToolEntry.metadata.sideEffectScope, "none");
  assert.equal(previewMockupToolEntry.permission?.permission, "read");
  assert.equal(COMPACT_PROFILE_TOOL_NAMES.has("PreviewMockup"), false);
  assert.match(previewMockupToolEntry.metadata.description, /\.orvlet\/mockups\//u);
  assert.match(previewMockupToolEntry.metadata.description, /current content/u);
});

test("row 2031: paths must be .html files under .orvlet/mockups/, relative and without .. or .git", () => {
  assert.deepEqual(checkMockupPath(".orvlet/mockups/a.html"), { rel: ".orvlet/mockups/a.html" });
  assert.deepEqual(checkMockupPath(".orvlet\\mockups\\sub\\b.htm"), { rel: ".orvlet/mockups/sub/b.htm" });
  for (const bad of ["", "mock.html", "/etc/a.html", "C:/a.html", ".orvlet/mockups/../../x.html", "../.orvlet/mockups/a.html", ".orvlet/mockups/a.txt", ".orvlet/mockups/.hidden.html", ".orvlet/mockups/.git/a.html", "src/a.html"]) {
    assert.ok("error" in checkMockupPath(bad), `refused: ${JSON.stringify(bad)}`);
  }
});

test("row 2031: the folder needs a .gitignore with *, then existing small files are accepted and nothing is written", async () => {
  await withProject(async (root) => {
    await writeFile(join(root, ".orvlet", "mockups", "before.html"), HTML);
    await writeFile(join(root, ".orvlet", "mockups", "after.html"), `${HTML}<b>new</b>`);
    const noIgnore = await call(root, { after: ".orvlet/mockups/after.html" });
    assert.equal(noIgnore.status, "failed");
    assert.match(noIgnore.error, /Create \.orvlet\/mockups\/\.gitignore containing a single line "\*"/u);
    await writeFile(join(root, ".orvlet", "mockups", ".gitignore"), "# comment\nother\n");
    assert.equal((await call(root, { after: ".orvlet/mockups/after.html" })).status, "failed", "a gitignore without * is not enough");

    await writeFile(join(root, ".orvlet", "mockups", ".gitignore"), "*\n");
    const before = await readdir(join(root, ".orvlet", "mockups"));
    const ok = await call(root, { title: "New header", before: ".orvlet/mockups/before.html", after: ".orvlet/mockups/after.html" });
    assert.deepEqual(ok, { status: "success", title: "New header", before: ".orvlet/mockups/before.html", beforeBytes: HTML.length, after: ".orvlet/mockups/after.html", afterBytes: HTML.length + "<b>new</b>".length });
    assert.deepEqual(await readdir(join(root, ".orvlet", "mockups")), before, "no file was written");
    assert.match(String(formatPreviewMockupModelContent(ok)), /Showing \.orvlet\/mockups\/before\.html \(before\) and \.orvlet\/mockups\/after\.html \(after\)/u);
    const afterOnly = await call(root, { after: ".orvlet/mockups/after.html" });
    assert.equal(afterOnly.status, "success");
    assert.equal(afterOnly.before, undefined);
  });
});

test("row 2031: a missing, oversized, non-regular or linked-out mockup is refused with a reason", async () => {
  await withProject(async (root, base) => {
    const dir = join(root, ".orvlet", "mockups");
    await writeFile(join(dir, ".gitignore"), "*\n");
    await writeFile(join(dir, "big.html"), "x".repeat(MOCKUP_MAX_BYTES + 1));
    await mkdir(join(dir, "folder.html"));
    await mkdir(join(base, "outside"));
    await writeFile(join(base, "outside", "o.html"), HTML);
    await symlink(join(base, "outside"), join(dir, "link"));
    assert.match((await call(root, { after: ".orvlet/mockups/missing.html" })).error, /No such file: \.orvlet\/mockups\/missing\.html\. Write it first/u);
    assert.match((await call(root, { after: ".orvlet/mockups/big.html" })).error, /larger than 512 KiB/u);
    assert.match((await call(root, { after: ".orvlet/mockups/folder.html" })).error, /not a regular file/u);
    assert.match((await call(root, { after: ".orvlet/mockups/link/o.html" })).error, /outside the workspace/u);
    await writeFile(join(dir, "ok.html"), HTML);
    assert.match((await call(root, { before: ".orvlet/mockups/missing.html", after: ".orvlet/mockups/ok.html" })).error, /missing\.html/u, "the before file is checked too");
    assert.match((await call(root, { after: "src/a.html" })).error, /under \.orvlet\/mockups\//u);
  });
});

test("row 2031: an invalid result reads as invalid, a failure keeps its reason", () => {
  assert.match(String(formatPreviewMockupModelContent({ nope: true })), /invalid result/u);
  assert.match(String(formatPreviewMockupModelContent({ status: "failed", error: "No such file" })), /^PreviewMockup failed: No such file/u);
});
