// Run with: pnpm exec tsx --test packages/services/test/texCompile.test.ts
// Row 1792 (specs/file-editor.md, "Live TeX preview"): the Host compiles a .tex draft with a locally
// installed TeX engine. These tests drive the real Host compiler against a stand-in engine script that
// follows the pdflatex command-line contract (a real engine is exercised by texCompileRealEngine.test.ts
// when one is installed).
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test, { type TestContext } from "node:test";
import { parseTexDiagnostics, texLogTail, type TexCompileRequest } from "../../shared/src/texCompile.ts";
import { createWorkspaceTextFileEditor } from "../src/file/workspaceTextFileEdit.ts";
import { createTexCompiler, findTexEngine, needsRerun, texEngineCommand, texJobName } from "../src/file/texCompile.ts";

// A pdflatex stand-in: records how it was called, fails on \\boom, asks for one rerun when the source
// has \\ref and no .aux marker exists yet, sleeps on \\sleep, and writes "<job>.pdf" and "<job>.log".
const FAKE_PDFLATEX = `#!/bin/sh
out=""; job="main"; tex=""
for arg in "$@"; do
  case "$arg" in
    -output-directory=*) out="\${arg#-output-directory=}" ;;
    -jobname=*) job="\${arg#-jobname=}" ;;
    -*) ;;
    *) tex="$arg" ;;
  esac
done
echo "$@" >> "$ORVLET_FAKE_TEX_LOG/args.txt"
echo "cwd=$(pwd)" >> "$ORVLET_FAKE_TEX_LOG/args.txt"
echo "TEXINPUTS=$TEXINPUTS" >> "$ORVLET_FAKE_TEX_LOG/args.txt"
src=$(cat "$tex")
case "$src" in *'\\sleep'*) sleep 30 ;; esac
case "$src" in
  *'\\boom'*)
    printf '%s\\n' "This is FakeTeX" "./$job.tex:3: Undefined control sequence." "l.3 \\\\boom" "! Undefined control sequence." "l.3 \\\\boom" > "$out/$job.log"
    cat "$out/$job.log"; exit 1 ;;
esac
case "$src" in
  *'\\ref'*) if [ ! -f "$out/$job.rerun" ]; then touch "$out/$job.rerun"; printf '%s\\n' "LaTeX Warning: Label(s) may have changed. Rerun to get cross-references right." > "$out/$job.log"; printf '%s' "%PDF-1.4 pass1" > "$out/$job.pdf"; exit 0; fi ;;
esac
printf '%s\\n' "LaTeX Warning: Reference x on page 1 undefined on input line 5." > "$out/$job.log"
printf '%s' "%PDF-1.4 fake:$src" > "$out/$job.pdf"
exit 0
`;

async function fixture(t: TestContext, timeoutMs = 20_000) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-tex-test-")));
  const workspaceRoot = join(root, "paper");
  const bin = join(root, "bin");
  const records = join(root, "records");
  await mkdir(workspaceRoot);
  await mkdir(bin);
  await mkdir(records);
  const engine = join(bin, "pdflatex");
  await writeFile(engine, FAKE_PDFLATEX);
  await chmod(engine, 0o755);
  const path = join(workspaceRoot, "main.tex");
  await writeFile(path, "\\documentclass{article}\\begin{document}On disk\\end{document}\n");
  const env = { ...process.env, ORVLET_FAKE_TEX_LOG: records };
  const compiler = createTexCompiler(createWorkspaceTextFileEditor(), {
    env,
    timeoutMs,
    findEngine: async () => ({ name: "pdflatex", path: engine }),
  });
  t.after(async () => {
    compiler.disposeAll();
    await rm(root, { recursive: true, force: true });
  });
  const request = (content: string, requestId = "r1", overrides: Partial<TexCompileRequest> = {}): TexCompileRequest => ({
    workspaceRoot,
    path,
    content,
    requestId,
    ...overrides,
  });
  return { root, workspaceRoot, path, bin, records, compiler, request, engine };
}

test("the engine command turns shell escape off, writes outside the project and reads the file's folder", () => {
  const input = { texFile: "/tmp/o/main.tex", outDir: "/tmp/o", jobName: "main", sourceDir: "/p/paper" };
  const classic = texEngineCommand({ name: "xelatex", path: "/bin/xelatex" }, input);
  assert.equal(classic.file, "/bin/xelatex");
  assert.deepEqual(classic.args, [
    "-interaction=nonstopmode", "-halt-on-error", "-file-line-error", "-no-shell-escape",
    "-output-directory=/tmp/o", "-jobname=main", "/tmp/o/main.tex",
  ]);
  assert.equal(classic.env.TEXINPUTS, `/p/paper${delimiter}`);
  const tectonic = texEngineCommand({ name: "tectonic", path: "/bin/tectonic" }, input);
  assert.ok(tectonic.args.includes("--only-cached"), "tectonic never downloads");
  assert.ok(!tectonic.args.includes("shell-escape") && !tectonic.args.some((arg) => arg.includes("shell-escape")), "tectonic's shell escape stays at its default, off");
  assert.ok(tectonic.args.includes("search-path=/p/paper"), "the file's folder is searched");
  assert.deepEqual(tectonic.args.slice(0, 4), ["-X", "compile", "--outdir", "/tmp/o"]);
  const latexmk = texEngineCommand({ name: "latexmk", path: "/bin/latexmk" }, input);
  assert.ok(latexmk.args.some((arg) => arg.startsWith("-pdflatex=pdflatex -no-shell-escape")));
  for (const command of [classic, tectonic, latexmk]) assert.ok(!command.args.some((arg) => /shell-escape(?!$)/u.test(arg) && !/-no-shell-escape/u.test(arg)));
  assert.equal(texJobName("/p/My Paper (v2).tex"), "My-Paper-v2");
  assert.equal(texJobName("/p/....tex"), "main");
});

test("engine discovery follows the preference order and finds nothing when none is installed", async () => {
  const have = new Set(["/opt/x/xelatex", "/opt/x/tectonic", "/opt/y/pdflatex"]);
  const isExecutable = async (path: string) => have.has(path);
  assert.deepEqual(await findTexEngine({ PATH: ["/opt/x", "/opt/y"].join(delimiter) }, isExecutable), { name: "pdflatex", path: "/opt/y/pdflatex" });
  assert.deepEqual(await findTexEngine({ PATH: "/opt/x" }, isExecutable), { name: "xelatex", path: "/opt/x/xelatex" });
  assert.equal(await findTexEngine({ PATH: "/opt/none" }, async () => false), null);
});

test("log parsing finds file-line errors, classic bang errors with their line, and warnings", () => {
  const log = [
    "./main.tex:12: Undefined control sequence.",
    "l.12 \\foo",
    "! Undefined control sequence.",
    "l.12 \\foo",
    "! LaTeX Error: File `x.sty' not found.",
    "",
    "l.3 \\usepackage{x}",
    "LaTeX Warning: Reference `a' on page 1 undefined on input line 9.",
    "Package hyperref Warning: Token not allowed in a PDF string on input line 4.",
  ].join("\n");
  assert.deepEqual(parseTexDiagnostics(log), [
    { severity: "error", message: "Undefined control sequence.", line: 12 },
    { severity: "error", message: "LaTeX Error: File `x.sty' not found.", line: 3 },
    { severity: "warning", message: "Reference `a' on page 1 undefined", line: 9 },
    { severity: "warning", message: "Token not allowed in a PDF string", line: 4 },
  ]);
  assert.equal(needsRerun("LaTeX Warning: Label(s) may have changed. Rerun to get cross-references right."), true);
  assert.equal(needsRerun("all good"), false);
  assert.equal(texLogTail("a\nb\nc\nd", 5), "c\nd");
});

test("the draft (not the saved file) is compiled and the PDF comes back; the project is not written to", async (t) => {
  const f = await fixture(t);
  const before = await readdir(f.workspaceRoot);
  const result = await f.compiler.compile(f.request("DRAFT TEXT"));
  assert.equal(result.status, "ok");
  if (result.status !== "ok") return;
  assert.equal(result.engine, "pdflatex");
  assert.equal(Buffer.from(result.pdfBase64, "base64").toString(), "%PDF-1.4 fake:DRAFT TEXT");
  assert.equal(result.pdfBytes, Buffer.from(result.pdfBase64, "base64").length);
  assert.deepEqual(result.warnings.map((warning) => warning.line), [5]);
  assert.deepEqual(await readdir(f.workspaceRoot), before, "no aux, log or pdf appears in the project folder");
  assert.equal(await readFile(f.path, "utf8"), "\\documentclass{article}\\begin{document}On disk\\end{document}\n", "the saved file is untouched");
  const record = await readFile(join(f.records, "args.txt"), "utf8");
  assert.match(record, /-no-shell-escape/);
  assert.match(record, new RegExp(`TEXINPUTS=${f.workspaceRoot.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}${delimiter}`), "the file's folder is searched for \\input and figures");
  const cwd = /cwd=(.*)/u.exec(record)![1]!;
  assert.notEqual(cwd, f.workspaceRoot, "the engine runs in a private temporary folder");
  assert.deepEqual(await readdir(cwd).catch(() => "removed"), "removed", "the temporary folder is deleted afterwards");
});

test("a failing compile reports errors with lines and the log tail, and a later good compile still works", async (t) => {
  const f = await fixture(t);
  const failed = await f.compiler.compile(f.request("line1\nline2\n\\boom\n"));
  assert.equal(failed.status, "failed");
  if (failed.status !== "failed") return;
  assert.deepEqual(failed.diagnostics.filter((diagnostic) => diagnostic.severity === "error")[0], { severity: "error", message: "Undefined control sequence.", line: 3 });
  assert.match(failed.logTail, /Undefined control sequence/);
  const fixed = await f.compiler.compile(f.request("fine", "r2"));
  assert.equal(fixed.status, "ok");
});

test("a pass that asks for a rerun is repeated once so cross-references settle", async (t) => {
  const f = await fixture(t);
  const result = await f.compiler.compile(f.request("see \\ref{a}"));
  assert.equal(result.status, "ok");
  if (result.status !== "ok") return;
  assert.match(Buffer.from(result.pdfBase64, "base64").toString(), /fake:see/);
  const passes = (await readFile(join(f.records, "args.txt"), "utf8")).split("\n").filter((line) => line.startsWith("-interaction"));
  assert.equal(passes.length, 2);
});

test("a newer compile of the same file stops the older one", async (t) => {
  const f = await fixture(t);
  const slow = f.compiler.compile(f.request("\\sleep", "old"));
  await new Promise((resolve) => setTimeout(resolve, 400));
  const fresh = await f.compiler.compile(f.request("fresh", "new"));
  assert.equal(fresh.status, "ok");
  assert.deepEqual(await slow, { status: "cancelled" });
});

test("cancel stops the matching request only, and a hung engine times out", async (t) => {
  const f = await fixture(t, 700);
  const running = f.compiler.compile(f.request("\\sleep", "a"));
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.deepEqual(await f.compiler.cancel({ workspaceRoot: f.workspaceRoot, path: f.path, requestId: "other" }), { cancelled: false });
  const timed = await running;
  assert.equal(timed.status, "timed-out");
  const second = f.compiler.compile(f.request("\\sleep", "b"));
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.deepEqual(await f.compiler.cancel({ workspaceRoot: f.workspaceRoot, path: f.path, requestId: "b" }), { cancelled: true });
  assert.deepEqual(await second, { status: "cancelled" });
});

test("without an installed engine the Host says so and compiles nothing", async (t) => {
  const f = await fixture(t);
  const compiler = createTexCompiler(createWorkspaceTextFileEditor(), { findEngine: async () => null });
  t.after(() => compiler.disposeAll());
  const result = await compiler.compile(f.request("x"));
  assert.equal(result.status, "no-engine");
  if (result.status === "no-engine") assert.match(result.message, /Install MacTeX or BasicTeX/);
});

test("only .tex files inside the workspace compile; links out of it and bad requests are refused", async (t) => {
  const f = await fixture(t);
  const txt = join(f.workspaceRoot, "notes.txt");
  await writeFile(txt, "x");
  assert.equal((await f.compiler.compile(f.request("x", "r", { path: txt }))).status, "refused");
  const outside = join(f.root, "outside.tex");
  await writeFile(outside, "x");
  assert.equal((await f.compiler.compile(f.request("x", "r", { path: outside }))).status, "refused");
  const link = join(f.workspaceRoot, "link.tex");
  await symlink(outside, link);
  assert.equal((await f.compiler.compile(f.request("x", "r", { path: link }))).status, "refused");
  assert.equal((await f.compiler.compile(f.request("x", "r", { path: join(f.workspaceRoot, ".git", "x.tex") }))).status, "refused");
  assert.equal((await f.compiler.compile({ ...f.request("x"), extra: 1 } as never)).status, "refused");
  assert.equal((await f.compiler.compile(f.request("x".repeat(2 * 1024 * 1024 + 1)))).status, "refused");
  assert.equal(await readFile(join(f.records, "args.txt"), "utf8").catch(() => ""), "", "no engine process was started for any refused request");
});
