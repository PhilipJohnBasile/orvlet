// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/latex-paper.row1481.test.ts
// LaTeX paper workspace (specs/latex-paper-workspace.md, ledger row 1481): a synthetic multi-file
// paper with two bibliographies and two figures compiles with diagnostics; a broken reference and a
// broken citation are repaired as single-span edits with backups; coauthor comments round-trip.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cp, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import test from "node:test";
import { parseBibtex, searchCitations } from "@orvlet/shared/latex-paper-bibtex";
import {
  createPaperCommentAnchor,
  mergePaperReviewBundle,
  PaperCommentConflictError,
  resolvePaperCommentAnchor,
  type PaperReviewBundle,
} from "@orvlet/shared/latex-paper-comments";
import { escapeLatexText, planPaperDictation } from "@orvlet/shared/latex-paper-dictation";
import { latexToMathml, unicodeMathToLatex } from "@orvlet/shared/latex-paper-math";
import { analyzePaper, maskLatex } from "@orvlet/shared/latex-paper-project";
import { isSingleSpanEdit, planPaperRepair } from "@orvlet/shared/latex-paper-repair";
import { compilePaper } from "@orvlet/shared/latex-paper-render";
import { runPaperCommand } from "../src/paper-command.ts";
import { applyPaperSourceEdit } from "../src/paper-store.ts";
import { isLightCommandInvocation } from "../src/mcp-serve/invocation.ts";
import { runLightCommand } from "../src/light-commands.ts";

const FIXTURE = join(import.meta.dirname, "fixtures", "latex-paper");
const REF_ID = "undefined-reference@sections/results.tex:2:65";
const CITE_ID = "undefined-citation@sections/results.tex:3:43";

function capture() {
  let value = "";
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      value += chunk.toString();
      callback();
    },
  });
  return { stream, text: () => value };
}

async function project(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-paper-"));
  await cp(FIXTURE, directory, { recursive: true });
  return directory;
}

let clock = Date.parse("2026-10-11T08:00:00.000Z");
let counter = 0;
type FakeTranscriber = NonNullable<Parameters<typeof runPaperCommand>[0]["transcribe"]>;
async function paper(cwd: string, ...argv: string[]) {
  return await paperWith({}, cwd, ...argv);
}
async function paperWith(extra: { transcribe?: FakeTranscriber; env?: NodeJS.ProcessEnv }, cwd: string, ...argv: string[]) {
  const stdout = capture();
  const stderr = capture();
  const code = await runPaperCommand({
    ...extra,
    argv,
    stdout: stdout.stream,
    stderr: stderr.stream,
    cwd,
    now: () => new Date((clock += 1000)),
    newId: () => `test-id-${String((counter += 1)).padStart(4, "0")}`,
  });
  return { code, out: stdout.text(), err: stderr.text() };
}

async function snapshot(directory: string, skip = new Set([".orvlet", "build"])): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  const walk = async (path: string, prefix: string) => {
    for (const entry of await readdir(path, { withFileTypes: true })) {
      if (skip.has(entry.name)) continue;
      const child = join(path, entry.name);
      if (entry.isDirectory()) await walk(child, `${prefix}${entry.name}/`);
      else files.set(`${prefix}${entry.name}`, (await readFile(child)).toString("base64"));
    }
  };
  await walk(directory, "");
  return files;
}

test("paper is a light command and honors --cwd", async () => {
  assert.equal(isLightCommandInvocation(["paper", "check"]), true);
  const directory = await project();
  try {
    const stdout = capture();
    const stderr = capture();
    const code = await runLightCommand({
      argv: ["paper", "check", "--cwd", directory, "--json"],
      stdin: process.stdin,
      stdout: stdout.stream,
      stderr: stderr.stream,
      env: {},
      cwd: () => tmpdir(),
      version: "test",
    });
    assert.equal(code, 1, stderr.text());
    assert.equal(JSON.parse(stdout.text()).root, "main.tex");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("masking ignores comments and verbatim but keeps offsets and escaped percent", () => {
  const text = "a 50\\% b % \\ref{x}\n\\begin{verbatim}\n\\cite{y} % z\n\\end{verbatim}\\verb|\\ref{q}| c";
  const masked = maskLatex(text);
  assert.equal(masked.length, text.length);
  assert.ok(masked.includes("50\\% b "));
  assert.ok(!masked.includes("\\ref{x}"));
  assert.ok(!masked.includes("\\cite{y}"));
  assert.ok(!masked.includes("\\ref{q}"));
  assert.equal(masked.split("\n").length, text.split("\n").length);
});

test("BibTeX: macros, quotes, bare numbers, months, concatenation and errors", () => {
  const parsed = parseBibtex(
    "x.bib",
    '@string{jn = "Journal of Tests"}\n@article{a1, title = "Quoted {Title}", journal = jn # " B", year = 2020, month = mar}\n@book{broken title = {x}}\n@misc{b2, title={Ok}}',
  );
  assert.equal(parsed.entries.length, 2);
  assert.deepEqual(parsed.entries[0]?.fields, { title: "Quoted {Title}", journal: "Journal of Tests B", year: "2020", month: "March" });
  assert.equal(parsed.errors.length, 1);
  assert.equal(parsed.errors[0]?.line, 3);
});

test("the multi-file fixture compiles with numbered output and surfaces the broken reference and citation", async () => {
  const directory = await project();
  try {
    const before = await snapshot(directory);
    const result = await paper(directory, "build", "--json");
    assert.equal(result.code, 1, result.err);
    const log = JSON.parse(result.out);
    assert.equal(log.object, "orvlet.paper-compile-log");
    assert.deepEqual(log.files.map((file: { path: string }) => file.path), [
      "main.tex", "sections/introduction.tex", "sections/method.tex", "sections/results.tex", "refs.bib", "extra.bib",
    ]);
    assert.deepEqual(log.figures.map((figure: { resolved: string }) => figure.resolved), ["figures/pipeline.png", "figures/accuracy.svg"]);
    assert.deepEqual(log.stats, { files: 6, labels: 8, references: 7, citations: 5, bibEntries: 5, citedEntries: 3, figures: 2, tables: 1, equations: 3 });
    assert.deepEqual(log.citationOrder, ["vaswani2017attention", "devlin2019bert", "kaplan2020scaling"]);
    assert.deepEqual(log.labels["eq:loss"], { number: "1", kind: "equation" });
    assert.deepEqual(log.labels["eq:compute"], { number: "2", kind: "equation" });
    assert.deepEqual(log.labels["fig:accuracy"], { number: "2", kind: "figure" });
    assert.deepEqual(log.labels["tab:results"], { number: "1", kind: "table" });
    assert.deepEqual(log.labels["sec:results"], { number: "3", kind: "section" });
    const errors = log.diagnostics.filter((item: { severity: string }) => item.severity === "error");
    assert.deepEqual(errors.map((item: { id: string }) => item.id), [REF_ID, CITE_ID]);
    assert.deepEqual(errors[0].suggestions, ["fig:accuracy"]);
    assert.deepEqual(errors[1].suggestions, ["hoffmann2022training"]);
    // The commented-out \ref{sec:nowhere} and \cite{nobody2000} never count.
    assert.ok(!result.out.includes("sec:nowhere") && !result.out.includes("nobody2000"));
    const html = await readFile(join(directory, "build", "paper.html"), "utf8");
    assert.ok(html.includes('<span class="section-number">3.1</span> Discussion'));
    assert.ok(html.includes('<img src="../figures/pipeline.png" alt="pipeline">'));
    assert.ok(html.includes('<img src="../figures/accuracy.svg" alt="figures/accuracy">'));
    assert.ok(html.includes("Figure 2:</span> Accuracy against compute"));
    assert.ok(html.includes('Figure\u00a0<span class="unresolved">??</span>'));
    assert.ok(html.includes('following\u00a0[<span class="unresolved">?</span>]'));
    assert.ok(html.includes('<mfrac><mrow><msub><mi>C</mi><mn>0</mn></msub></mrow><mi>C</mi></mfrac>'));
    assert.ok(html.includes("<mtext>(2)</mtext>") && html.includes("<mtext>(3)</mtext>"));
    assert.ok(html.includes('[<a class="cite" href="#bib-kaplan2020scaling">3</a>, p.\u00a07]'));
    assert.ok(html.includes("Kaplan et al. ["));
    assert.ok(html.includes("50% stays text"));
    assert.ok(html.includes('<li id="bib-devlin2019bert" value="2">'));
    assert.ok(html.includes("Ada Example, Ben Sample"));
    const after = await snapshot(directory);
    assert.deepEqual(after, before, "build writes nothing but build/");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("repair: dry run writes nothing; apply edits exactly one span, keeps a backup and other files", async () => {
  const directory = await project();
  try {
    const original = await snapshot(directory);
    const resultsPath = join(directory, "sections", "results.tex");
    const originalText = await readFile(resultsPath, "utf8");
    const modeBefore = (await stat(resultsPath)).mode & 0o777;

    const dry = await paper(directory, "repair", REF_ID, "--json");
    assert.equal(dry.code, 0, dry.err);
    assert.deepEqual(JSON.parse(dry.out).applied, false);
    assert.deepEqual(await snapshot(directory), original);

    const refused = await paper(directory, "repair", REF_ID, "--to", "fig:nonexistent", "--apply");
    assert.equal(refused.code, 1);
    assert.match(refused.err, /not an existing label/u);
    const notRepairable = await paper(directory, "repair", "unused-bib-entry@extra.bib:9:1", "--apply");
    assert.equal(notRepairable.code, 1);
    assert.deepEqual(await snapshot(directory), original);

    const applied = await paper(directory, "repair", REF_ID, "--apply", "--json");
    assert.equal(applied.code, 0, applied.err);
    const receipt = JSON.parse(applied.out);
    assert.equal(receipt.to, "fig:accuracy");
    assert.deepEqual(receipt.remainingErrors, [CITE_ID]);
    const repaired = await readFile(resultsPath, "utf8");
    const start = originalText.indexOf("fig:acuracy");
    assert.ok(isSingleSpanEdit(originalText, repaired, start, start + "fig:acuracy".length, "fig:accuracy"));
    assert.equal(await readFile(receipt.backup, "utf8"), originalText);
    assert.equal((await stat(resultsPath)).mode & 0o777, modeBefore);
    const now = await snapshot(directory);
    for (const [path, bytes] of original) if (path !== "sections/results.tex") assert.equal(now.get(path), bytes, path);

    const second = await paper(directory, "repair", CITE_ID, "--apply");
    assert.equal(second.code, 0, second.err);
    assert.match(second.out, /0 errors remain/u);
    const check = await paper(directory, "check");
    assert.equal(check.code, 0, check.out);
    const gone = await paper(directory, "repair", CITE_ID, "--apply");
    assert.equal(gone.code, 1);
    assert.match(gone.err, /No diagnostic/u);
    const backups = await readdir(join(directory, ".orvlet", "paper", "backups"));
    assert.equal(backups.length, 2);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("repair refuses when the source changed after analysis", async () => {
  const directory = await project();
  try {
    const project1 = { root: "main.tex", files: new Map<string, string>(), paths: new Set<string>() };
    for (const [path, bytes] of await snapshot(directory)) {
      project1.paths.add(path);
      if (/\.(?:tex|bib)$/u.test(path)) project1.files.set(path, Buffer.from(bytes, "base64").toString("utf8"));
    }
    const analysis = analyzePaper(project1);
    const changed = { ...project1, files: new Map(project1.files) };
    changed.files.set("sections/results.tex", `% edited\n${project1.files.get("sections/results.tex") ?? ""}`);
    assert.throws(() => planPaperRepair(changed, analysis, REF_ID), /changed since it was analyzed/u);
    assert.ok(planPaperRepair(project1, analysis, REF_ID).after.includes("fig:accuracy"));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

async function backupFiles(directory: string): Promise<string[]> {
  const root = join(directory, ".orvlet", "paper", "backups");
  const found: string[] = [];
  const walk = async (path: string) => {
    let entries;
    try {
      entries = await readdir(path, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const child = join(path, entry.name);
      if (entry.isDirectory()) await walk(child);
      else found.push(child);
    }
  };
  await walk(root);
  return found;
}

test("a non-UTF-8 source is reported and never rewritten: its bytes survive a refused repair", async () => {
  const directory = await project();
  try {
    const resultsPath = join(directory, "sections", "results.tex");
    // A Latin-1 comment line (0xE9, 0xEF) after the broken reference; the reference offsets are unchanged.
    const latin1 = Buffer.concat([await readFile(resultsPath), Buffer.from([0x25, 0x20, 0x43, 0x61, 0x66, 0xe9, 0x20, 0x6e, 0x61, 0xef, 0x76, 0x65, 0x0a])]);
    await writeFile(resultsPath, latin1);
    const before = await snapshot(directory);

    const check = await paper(directory, "check", "--json");
    const log = JSON.parse(check.out);
    const warning = log.diagnostics.find((item: { code: string }) => item.code === "non-utf8-source");
    assert.ok(warning, check.out);
    assert.equal(warning.file, "sections/results.tex");
    assert.equal(warning.severity, "warning");
    assert.equal(warning.column, 6);
    assert.equal(log.files.find((item: { path: string }) => item.path === "sections/results.tex").sha256, createHash("sha256").update(latin1).digest("hex"));

    const dry = await paper(directory, "repair", REF_ID);
    assert.equal(dry.code, 1);
    assert.match(dry.err, /not valid UTF-8/u);
    const applied = await paper(directory, "repair", REF_ID, "--apply");
    assert.equal(applied.code, 1);
    assert.match(applied.err, /not valid UTF-8/u);
    assert.ok((await readFile(resultsPath)).equals(latin1));
    assert.deepEqual(await snapshot(directory), before);
    assert.deepEqual(await backupFiles(directory), []);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("the store refuses to rewrite invalid UTF-8 even when handed a plan from lossy text", async () => {
  const directory = await project();
  try {
    const resultsPath = join(directory, "sections", "results.tex");
    const latin1 = Buffer.concat([await readFile(resultsPath), Buffer.from([0x25, 0x20, 0xe9, 0x0a])]);
    await writeFile(resultsPath, latin1);
    const lossy = latin1.toString("utf8");
    const start = lossy.indexOf("fig:acuracy");
    await assert.rejects(
      applyPaperSourceEdit(directory, { file: "sections/results.tex", before: lossy, start, end: start + "fig:acuracy".length, replacement: "fig:accuracy" }, new Date()),
      /not valid UTF-8/u,
    );
    assert.ok((await readFile(resultsPath)).equals(latin1));
    assert.deepEqual(await backupFiles(directory), []);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("repair keeps a byte-order mark and multi-byte UTF-8 byte-exact, in the source and the backup", async () => {
  const directory = await project();
  try {
    const resultsPath = join(directory, "sections", "results.tex");
    const plain = await readFile(resultsPath);
    const original = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), plain, Buffer.from("% Café naïve — 𝛼\n", "utf8")]);
    await writeFile(resultsPath, original);
    // The BOM shifts the column of the broken reference by one character.
    const check = await paper(directory, "check", "--json");
    const id = JSON.parse(check.out).diagnostics.find((item: { code: string }) => item.code === "undefined-reference").id;
    const applied = await paper(directory, "repair", id, "--apply", "--json");
    assert.equal(applied.code, 0, applied.err);
    const receipt = JSON.parse(applied.out);
    assert.ok((await readFile(receipt.backup)).equals(original));
    assert.equal(receipt.sourceSha256Before, createHash("sha256").update(original).digest("hex"));
    const at = original.indexOf("fig:acuracy");
    const expected = Buffer.concat([original.subarray(0, at), Buffer.from("fig:accuracy"), original.subarray(at + "fig:acuracy".length)]);
    assert.ok((await readFile(resultsPath)).equals(expected));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("dictated text is literal LaTeX: specials escaped, whitespace collapsed, spacing kept", () => {
  assert.equal(escapeLatexText("  50% of {x}\u0007\n costs $5 & #1 a_b ~ ^ \\ end  "), "50\\% of \\{x\\} costs \\$5 \\& \\#1 a\\_b \\textasciitilde{} \\textasciicircum{} \\textbackslash{} end");
  const text = "We model the loss as a power law in compute $C$:\n";
  const after = planPaperDictation(text, { mode: "after", quote: "power law", transcript: " , fitted on held-out data" });
  assert.equal(after.after, "We model the loss as a power law , fitted on held-out data in compute $C$:\n");
  assert.equal(after.start, after.end);
  const replaced = planPaperDictation(text, { mode: "replace", quote: "power law", transcript: "saturating power law." });
  assert.equal(replaced.after, "We model the loss as a saturating power law. in compute $C$:\n");
  assert.throws(() => planPaperDictation(text, { mode: "after", quote: "o", transcript: "x" }), /occurs \d+ times/u);
  assert.equal(planPaperDictation(text, { mode: "after", quote: "o", occurrence: 2, transcript: "x" }).start, text.indexOf("o", text.indexOf("o") + 1) + 1);
  assert.throws(() => planPaperDictation(text, { mode: "after", quote: "absent", transcript: "x" }), /does not occur/u);
  assert.throws(() => planPaperDictation(text, { mode: "after", quote: "law", transcript: " \n " }), /Nothing was heard/u);
});

test("paper dictate: transcribes a recording, previews, then makes one backed-up edit", async () => {
  const directory = await project();
  try {
    const audio = join(directory, "note.wav");
    await writeFile(audio, Buffer.from("RIFF0000WAVEfmt "));
    const calls: Parameters<FakeTranscriber>[0][] = [];
    const transcribe: FakeTranscriber = async (request) => {
      calls.push(request);
      return { text: " fitted on 40% of the {held-out} data" };
    };
    const methodPath = join(directory, "sections", "method.tex");
    const original = await readFile(methodPath);
    const before = await snapshot(directory);
    const args = ["dictate", "--file", "sections/method.tex", "--audio", "note.wav", "--after", "power law", "--whisper", "/models/whisper-base", "--language", "en"];

    const dry = await paperWith({ transcribe }, directory, ...args, "--json");
    assert.equal(dry.code, 0, dry.err);
    const preview = JSON.parse(dry.out);
    assert.equal(preview.applied, false);
    assert.equal(preview.inserted, " fitted on 40\\% of the \\{held-out\\} data");
    assert.deepEqual(await snapshot(directory), before);
    assert.deepEqual(calls.map(({ audioPath, whisperPath, language }) => ({ audioPath, whisperPath, language })), [{ audioPath: audio, whisperPath: "/models/whisper-base", language: "en" }]);

    const applied = await paperWith({ transcribe }, directory, ...args, "--apply", "--json");
    assert.equal(applied.code, 0, applied.err);
    const receipt = JSON.parse(applied.out);
    assert.ok((await readFile(receipt.backup)).equals(original));
    const at = original.indexOf("power law") + "power law".length;
    const expected = Buffer.concat([original.subarray(0, at), Buffer.from(preview.inserted), original.subarray(at)]);
    assert.ok((await readFile(methodPath)).equals(expected));
    const now = await snapshot(directory);
    for (const [path, bytes] of before) if (path !== "sections/method.tex") assert.equal(now.get(path), bytes, path);
    assert.deepEqual(receipt.remainingErrors, [REF_ID, CITE_ID]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("paper dictate refuses before transcribing: absent quote, non-UTF-8 file, bad recording, no checkpoint; empty speech writes nothing", async () => {
  const directory = await project();
  try {
    await writeFile(join(directory, "note.wav"), Buffer.from("RIFF0000WAVEfmt "));
    await writeFile(join(directory, "note.txt"), "not audio");
    let calls = 0;
    const transcribe: FakeTranscriber = async () => {
      calls += 1;
      return { text: "   " };
    };
    const base = ["dictate", "--file", "sections/method.tex", "--audio", "note.wav", "--whisper", "/models/whisper-base"];
    const before = await snapshot(directory);
    const absent = await paperWith({ transcribe }, directory, ...base, "--after", "not in the file", "--apply");
    assert.equal(absent.code, 1);
    assert.match(absent.err, /does not occur/u);
    const both = await paperWith({ transcribe }, directory, ...base, "--after", "law", "--replace", "law");
    assert.equal(both.code, 2);
    const notAudio = await paperWith({ transcribe }, directory, "dictate", "--file", "sections/method.tex", "--audio", "note.txt", "--after", "power law", "--whisper", "/m");
    assert.equal(notAudio.code, 1);
    assert.match(notAudio.err, /WAV, MP3/u);
    const missing = await paperWith({ transcribe }, directory, "dictate", "--file", "sections/method.tex", "--audio", "gone.wav", "--after", "power law", "--whisper", "/m");
    assert.match(missing.err, /does not exist/u);
    const home = await mkdtemp(join(tmpdir(), "orvlet-paper-home-"));
    const noCheckpoint = await paperWith({ transcribe, env: { HOME: home } }, directory, "dictate", "--file", "sections/method.tex", "--audio", "note.wav", "--after", "power law");
    await rm(home, { recursive: true, force: true });
    assert.equal(noCheckpoint.code, 1);
    assert.match(noCheckpoint.err, /--whisper/u);
    const latin1Path = join(directory, "sections", "latin1.tex");
    await writeFile(latin1Path, Buffer.from([0x43, 0x61, 0x66, 0xe9, 0x0a]));
    const latin1 = await paperWith({ transcribe }, directory, "dictate", "--file", "sections/latin1.tex", "--audio", "note.wav", "--after", "Caf", "--whisper", "/m", "--apply");
    assert.equal(latin1.code, 1);
    assert.match(latin1.err, /not valid UTF-8/u);
    assert.equal(calls, 0, "nothing was transcribed");
    await rm(latin1Path);
    const silent = await paperWith({ transcribe }, directory, ...base, "--after", "power law", "--apply");
    assert.equal(silent.code, 1);
    assert.match(silent.err, /Nothing was heard/u);
    assert.equal(calls, 1);
    assert.deepEqual(await snapshot(directory), before);
    assert.deepEqual(await backupFiles(directory), []);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("paper dictate: an unexpected transcriber failure (network, timeout) exits 1 with a clear message and writes nothing", async () => {
  const directory = await project();
  try {
    await writeFile(join(directory, "note.wav"), Buffer.from("RIFF0000WAVEfmt "));
    const base = ["dictate", "--file", "sections/method.tex", "--audio", "note.wav", "--whisper", "/models/whisper-base", "--after", "power law", "--apply"];
    const before = await snapshot(directory);
    const failures: Array<[string, () => Error, RegExp]> = [
      ["network", () => Object.assign(new TypeError("fetch failed"), { cause: new Error("connect ECONNREFUSED 127.0.0.1:1") }), /Transcription failed: fetch failed \(connect ECONNREFUSED 127\.0\.0\.1:1\)\. Nothing was written\./u],
      ["timeout", () => new DOMException("The operation was aborted due to timeout", "TimeoutError"), /Transcription timed out\. Nothing was written\./u],
      ["other", () => new RangeError("bad frame"), /Transcription failed: bad frame\. Nothing was written\./u],
    ];
    for (const [name, failure, expected] of failures) {
      const transcribe: FakeTranscriber = async () => {
        throw failure();
      };
      const result = await paperWith({ transcribe }, directory, ...base);
      assert.equal(result.code, 1, `${name}: exit 1`);
      assert.match(result.err, expected, name);
      assert.doesNotMatch(result.err, /\n\s+at /u, `${name}: no stack trace`);
    }
    assert.deepEqual(await snapshot(directory), before);
    assert.deepEqual(await backupFiles(directory), []);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("diagnostics: missing input, cycle, missing figure and bibliography, duplicates, balance", () => {
  const files = new Map([
    ["main.tex", "\\documentclass{article}\n\\begin{document}\n\\input{a}\\input{nope}\n\\includegraphics{ghost}\n\\label{x}\\label{x}\n{unclosed\n\\begin{itemize}\n\\end{enumerate}\n\\bibliography{missing}\n\\end{document}\n"],
    ["a.tex", "\\input{main}\n}"],
  ]);
  const analysis = analyzePaper({ root: "main.tex", files, paths: new Set(files.keys()) });
  const codes = analysis.diagnostics.map((item) => item.code).sort();
  assert.deepEqual(codes, [
    "duplicate-label", "include-cycle", "missing-bibliography", "missing-figure", "missing-input", "unbalanced-braces", "unbalanced-braces", "unbalanced-environment",
  ]);
});

test("citation search ranks local entries and requires every token", () => {
  const { entries } = parseBibtex("r.bib", "@article{kaplan2020scaling, title={Scaling Laws for Neural Language Models}, author={Kaplan, Jared}, year=2020}\n@article{hoffmann2022training, title={Training Compute-Optimal Large Language Models}, author={Hoffmann, Jordan}, year=2022}");
  assert.deepEqual(searchCitations(entries, "language models").map((item) => item.key), ["hoffmann2022training", "kaplan2020scaling"]);
  assert.deepEqual(searchCitations(entries, "kaplan 2020").map((item) => item.key), ["kaplan2020scaling"]);
  assert.deepEqual(searchCitations(entries, "kaplan 2022"), []);
  assert.equal(searchCitations(entries, "hoffmann")[0]?.cite, "\\cite{hoffmann2022training}");
});

test("equation conversion: LaTeX to MathML and Unicode to LaTeX", () => {
  const sum = latexToMathml("\\sum_{i=1}^{n} x_i^2 \\leq \\sqrt[3]{\\frac{a}{b}}", { display: true });
  assert.deepEqual(sum.unknownCommands, []);
  assert.ok(sum.mathml.includes('display="block"'));
  assert.ok(sum.mathml.includes("<munderover><mo largeop=\"true\" movablelimits=\"true\">\u2211</mo>"));
  assert.ok(sum.mathml.includes("<msubsup><mi>x</mi><mi>i</mi><mn>2</mn></msubsup><mo>\u2264</mo><mroot>"));
  const matrix = latexToMathml("A = \\begin{pmatrix} 1 & 0 \\\\ 0 & 1 \\end{pmatrix}");
  assert.ok(matrix.mathml.includes("<mtable><mtr><mtd><mn>1</mn></mtd><mtd><mn>0</mn></mtd></mtr>"));
  const unknown = latexToMathml("x \\frobnicate y");
  assert.deepEqual(unknown.unknownCommands, ["frobnicate"]);
  assert.ok(unknown.mathml.includes("<merror>"));
  assert.ok(latexToMathml("a < b & c").mathml.includes("&lt;"));
  assert.equal(unicodeMathToLatex("E = mc\u00b2"), "E = mc^2");
  assert.equal(unicodeMathToLatex("\u2211\u1d62 x\u1d62 \u2264 \u221a(n+1)"), "\\sum_i x_i \\leq \\sqrt{n+1}");
  assert.equal(unicodeMathToLatex("\u03b1x \u2208 \u211d"), "\\alpha x \\in \u211d");
});

test("unknown math in the paper is a warning with its file and line", () => {
  const files = new Map([["main.tex", "\\documentclass{article}\n\\begin{document}\nText $x \\wibble y$.\n\\end{document}\n"]]);
  const result = compilePaper({ root: "main.tex", files, paths: new Set(files.keys()) }, { assetHref: (path) => path });
  assert.deepEqual(result.diagnostics.map((item) => [item.code, item.severity, item.line]), [["unknown-math-command", "warning", 3]]);
});

test("rendering escapes user text", () => {
  const files = new Map([["main.tex", "\\documentclass{article}\n\\title{<script>alert(1)</script>}\n\\begin{document}\\maketitle\n<img src=x onerror=alert(1)> \\textbf{a&b}\n\\end{document}\n"]]);
  const html = compilePaper({ root: "main.tex", files, paths: new Set(files.keys()) }, { assetHref: (path) => path }).html;
  assert.ok(!html.includes("<script>alert") && !html.includes("<img src=x"));
  assert.ok(html.includes("&lt;img src=x onerror=alert(1)&gt;"));
});

test("anchors survive edits: anchored, moved and orphaned", () => {
  const text = "line one\nthe loss falls with compute\nline three\n";
  const anchor = createPaperCommentAnchor(text, "falls with compute");
  assert.equal(anchor.line, 2);
  assert.equal(resolvePaperCommentAnchor(text, anchor).state, "anchored");
  const moved = resolvePaperCommentAnchor(`new first line\n\n${text}`, anchor);
  assert.deepEqual([moved.state, moved.line], ["moved", 4]);
  assert.equal(resolvePaperCommentAnchor(text.replace("falls", "drops"), anchor).state, "orphaned");
  assert.throws(() => createPaperCommentAnchor("x y x", "x"), /occurs 2 times/u);
  assert.equal(createPaperCommentAnchor("x y x", "x", 2).suffix, "");
  // With two occurrences the recorded context decides, not the first match.
  const twice = "alpha beta\ngamma beta\n";
  const second = createPaperCommentAnchor(twice, "beta", 2);
  assert.equal(resolvePaperCommentAnchor(`zzz\n${twice}`, second).line, 3);
});

test("coauthor comments round-trip through review bundles between two copies of the paper", async () => {
  const ada = await project();
  const ben = await project();
  try {
    const sourcesBefore = await snapshot(ada);
    const added = await paper(ada, "comment", "add", "--file", "sections/method.tex", "--quote", "We model the loss as a power law", "--author", "Ada", "--body", "Cite the original power-law fit here.");
    assert.equal(added.code, 0, added.err);
    const second = await paper(ada, "comment", "add", "--file", "sections/results.tex", "--quote", "plots", "--author", "Ada", "--body", "Which compute range?");
    assert.equal(second.code, 0, second.err);
    const ambiguous = await paper(ada, "comment", "add", "--file", "sections/results.tex", "--quote", "compute", "--author", "Ada", "--body", "x");
    assert.equal(ambiguous.code, 1);
    assert.match(ambiguous.err, /occurs \d+ times/u);
    const absent = await paper(ada, "comment", "add", "--file", "sections/results.tex", "--quote", "not in the file", "--author", "Ada", "--body", "x");
    assert.equal(absent.code, 1);

    const bundle1 = join(ada, "review-ada.json");
    assert.equal((await paper(ada, "comment", "export", bundle1, "--author", "Ada")).code, 0);
    assert.equal((await paper(ada, "comment", "export", bundle1)).code, 1, "export never overwrites");

    const imported = await paper(ben, "comment", "import", bundle1, "--json");
    assert.equal(imported.code, 0, imported.err);
    assert.deepEqual(JSON.parse(imported.out), { added: 2, updated: 0, unchanged: 0 });
    const again = await paper(ben, "comment", "import", bundle1, "--json");
    assert.deepEqual(JSON.parse(again.out), { added: 0, updated: 0, unchanged: 2 });

    // Ben edits the text above the first comment; it moves but stays attached.
    const methodPath = join(ben, "sections", "method.tex");
    await writeFile(methodPath, `% Ben: draft note\n\n${await readFile(methodPath, "utf8")}`);
    const benList = JSON.parse((await paper(ben, "comment", "list", "--json")).out);
    assert.deepEqual(benList.map((item: { anchorState: string; line: number }) => [item.anchorState, item.line]), [["moved", 4], ["anchored", 2]]);

    const firstId = benList[0].id;
    assert.equal((await paper(ben, "comment", "reply", firstId, "--author", "Ben", "--body", "Added Kaplan et al. as the source.")).code, 0);
    assert.equal((await paper(ben, "comment", "resolve", firstId, "--author", "Ben")).code, 0);
    assert.equal((await paper(ben, "comment", "resolve", firstId, "--author", "Ben")).code, 1);
    const bundle2 = join(ben, "review-ben.json");
    assert.equal((await paper(ben, "comment", "export", bundle2, "--author", "Ben")).code, 0);

    // Meanwhile Ada replies to the second comment locally; the merge keeps both sides.
    const secondId = benList[1].id;
    assert.equal((await paper(ada, "comment", "reply", secondId, "--author", "Ada", "--body", "1e18 to 1e22 FLOPs.")).code, 0);
    const back = await paper(ada, "comment", "import", bundle2, "--json");
    assert.deepEqual(JSON.parse(back.out), { added: 0, updated: 1, unchanged: 1 });
    const adaAll = JSON.parse((await paper(ada, "comment", "list", "--all", "--json")).out);
    assert.equal(adaAll[0].status, "resolved");
    assert.deepEqual(adaAll[0].replies, [{ author: "Ben", body: "Added Kaplan et al. as the source." }]);
    assert.deepEqual(adaAll[1].replies, [{ author: "Ada", body: "1e18 to 1e22 FLOPs." }]);
    const adaOpen = JSON.parse((await paper(ada, "comment", "list", "--json")).out);
    assert.deepEqual(adaOpen.map((item: { id: string }) => item.id), [secondId]);

    // Reopening later on Ada's side wins over the older resolve when Ben imports again.
    assert.equal((await paper(ada, "comment", "reopen", firstId, "--author", "Ada")).code, 0);
    const bundle3 = join(ada, "review-ada-2.json");
    assert.equal((await paper(ada, "comment", "export", bundle3)).code, 0);
    assert.equal((await paper(ben, "comment", "import", bundle3)).code, 0);
    const benAll = JSON.parse((await paper(ben, "comment", "list", "--all", "--json")).out);
    assert.equal(benAll[0].status, "open");
    assert.equal(benAll[1].replies.length, 1);

    // Build lists open comments with their anchor state.
    await paper(ada, "build");
    const html = await readFile(join(ada, "build", "paper.html"), "utf8");
    assert.ok(html.includes("Review comments") && html.includes("Which compute range?") && html.includes("1e18 to 1e22 FLOPs."));

    // Comments never touch the sources.
    const sourcesAfter = await snapshot(ada, new Set([".orvlet", "build", "review-ada.json", "review-ada-2.json"]));
    assert.deepEqual(sourcesAfter, sourcesBefore);
  } finally {
    await rm(ada, { recursive: true, force: true });
    await rm(ben, { recursive: true, force: true });
  }
});

test("a conflicting or malformed bundle is refused and nothing is written", async () => {
  const directory = await project();
  try {
    assert.equal((await paper(directory, "comment", "add", "--file", "main.tex", "--quote", "Scaling Laws for Synthetic", "--author", "Ada", "--body", "Title ok?")).code, 0);
    const storePath = join(directory, ".orvlet", "paper", "comments.json");
    const store = JSON.parse(await readFile(storePath, "utf8"));
    const before = await readFile(storePath, "utf8");
    const forged: PaperReviewBundle = {
      object: "orvlet.paper-review-bundle", version: 1, exportedAt: "2026-10-11T09:00:00.000Z", exportedBy: "Mallory", files: {},
      comments: [{ ...store.comments[0], body: "Rewritten body" }],
    };
    assert.throws(() => mergePaperReviewBundle(store, forged), PaperCommentConflictError);
    const path = join(directory, "forged.json");
    await writeFile(path, JSON.stringify(forged));
    const refused = await paper(directory, "comment", "import", path);
    assert.equal(refused.code, 1);
    assert.match(refused.err, /different file, quote, author or body/u);
    await writeFile(path, JSON.stringify({ object: "orvlet.paper-review-bundle", version: 1, comments: [{ id: "../x" }] }));
    const malformed = await paper(directory, "comment", "import", path);
    assert.equal(malformed.code, 1);
    assert.match(malformed.err, /not a valid review bundle/u);
    assert.equal(await readFile(storePath, "utf8"), before);
    await writeFile(storePath, "{not json");
    const broken = await paper(directory, "comment", "list");
    assert.equal(broken.code, 1);
    assert.equal(await readFile(storePath, "utf8"), "{not json");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("usage errors exit 2", async () => {
  const directory = await project();
  try {
    assert.equal((await paper(directory)).code, 2);
    assert.equal((await paper(directory, "frobnicate")).code, 2);
    assert.equal((await paper(directory, "cite", "lookup", "x")).code, 2);
    assert.equal((await paper(directory, "--bogus")).code, 2);
    assert.equal((await paper(directory, "help")).code, 0);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
