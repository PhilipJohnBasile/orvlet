// Run with: pnpm exec tsx --test packages/services/test/texCompileRealEngine.test.ts
// Row 1792: the same Host compiler against a TeX engine really installed on this machine. It is
// skipped (not passed) when none is installed, so a pass here means a real PDF was typeset.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createWorkspaceTextFileEditor } from "../src/file/workspaceTextFileEdit.ts";
import { createTexCompiler, findTexEngine } from "../src/file/texCompile.ts";

const engine = await findTexEngine();
const skip = engine ? false : "no TeX engine is installed on this machine";

const GOOD = "\\documentclass{article}\n\\begin{document}\nHello from \\LaTeX{}. $E = mc^2$\n\\input{part}\n\\end{document}\n";

test("a real engine typesets the draft, resolves \\input from the file's folder and fails cleanly on a typo", { skip, timeout: 240_000 }, async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-tex-real-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceRoot = join(root, "paper");
  await mkdir(workspaceRoot);
  const path = join(workspaceRoot, "main.tex");
  await writeFile(path, "\\documentclass{article}\\begin{document}old\\end{document}\n");
  await writeFile(join(workspaceRoot, "part.tex"), "Second part from an included file.\n");
  const before = await readdir(workspaceRoot);
  const compiler = createTexCompiler(createWorkspaceTextFileEditor(), { timeoutMs: 180_000 });
  t.after(() => compiler.disposeAll());
  const good = await compiler.compile({ workspaceRoot, path, content: GOOD, requestId: "good" });
  assert.equal(good.status, "ok", JSON.stringify(good).slice(0, 2000));
  if (good.status !== "ok") return;
  const pdf = Buffer.from(good.pdfBase64, "base64");
  assert.equal(pdf.subarray(0, 5).toString("latin1"), "%PDF-", "a real PDF");
  assert.ok(pdf.length > 1000);
  assert.deepEqual(await readdir(workspaceRoot), before, "the project folder is not written to");
  const bad = await compiler.compile({ workspaceRoot, path, content: GOOD.replace("Hello", "\\nosuchcommand Hello"), requestId: "bad" });
  assert.equal(bad.status, "failed");
  if (bad.status === "failed") assert.ok(bad.diagnostics.some((diagnostic) => diagnostic.severity === "error"), JSON.stringify(bad).slice(0, 1500));
});
