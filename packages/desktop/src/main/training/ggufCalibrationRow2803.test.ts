// Rows 2803/2805: gathering a project's agent traces and measuring GGUF presets against the reference model.
//   pnpm exec tsx --tsconfig packages/desktop/tsconfig.json --test packages/desktop/src/main/training/ggufCalibrationRow2803.test.ts
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { claudeProjectFolder, gatherProjectTraces, genericCalibrationText, orvletSessionFolder, splitCalibrationText, splitTraceFile } from "./agentTraceGatherRow2803.js";
import { measureGgufCalibration } from "./ggufCalibrationRow2803.js";

async function workspace() {
  const root = await mkdtemp(join(tmpdir(), "row2803-"));
  const home = join(root, "home");
  const dataRoot = join(root, "data");
  const workspacePath = join(root, "project");
  await mkdir(workspacePath, { recursive: true });
  return { root, home, dataRoot, workspacePath };
}

const claudeLines = (index: number) => [
  JSON.stringify({ type: "summary", summary: "ignored" }),
  JSON.stringify({ type: "user", message: { role: "user", content: `Question ${index} about the build.` } }),
  JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "thinking", thinking: "ignored" }, { type: "text", text: `Answer ${index} with the exact command.` }] } }),
  JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: "ignored tool output" }] } }),
  JSON.stringify({ type: "assistant", isSidechain: true, message: { role: "assistant", content: "sidechain subagent answer is skipped" } }),
].join("\n");

test("gatherProjectTraces reads Claude Code transcripts and Orvlet sessions, writes counts only (row 2803)", async () => {
  const { root, home, dataRoot, workspacePath } = await workspace();
  const projectFolder = join(home, ".claude", "projects", claudeProjectFolder(workspacePath));
  await mkdir(projectFolder, { recursive: true });
  await writeFile(join(projectFolder, "session-a.jsonl"), `${claudeLines(1)}\n\n${claudeLines(2)}\n`);
  await writeFile(join(projectFolder, "broken.jsonl"), "not json\n");
  const sessions = orvletSessionFolder(dataRoot, workspacePath);
  await mkdir(sessions, { recursive: true });
  await writeFile(join(sessions, "sess_1.json"), JSON.stringify({ meta: {}, messages: [
    { role: "user", content: "Show me the failing test." },
    { role: "assistant", content: "It is the second assertion." },
  ] }));
  const outputPath = join(root, "out", "traces.jsonl");
  const gathered = await gatherProjectTraces({ workspacePath, dataRoot, outputPath, home });
  assert.equal(gathered.conversations, 2, "one Claude Code transcript and one Orvlet session");
  assert.equal(gathered.skipped, 1, "the broken file is counted, not guessed");
  assert.ok(gathered.characters > 0 && gathered.heldOut >= 2);
  assert.deepEqual(gathered.sources.map((source) => source.label), ["Claude Code project traces", "Orvlet session traces"]);
  const written = await readFile(outputPath, "utf8");
  const lines = written.trim().split("\n").map((line) => JSON.parse(line) as { messages: { role: string; content: string }[] });
  assert.equal(lines.length, 2);
  assert.deepEqual(lines[0]!.messages.map((message) => message.role), ["user", "assistant", "user", "assistant"]);
  assert.equal(lines[0]!.messages[1]!.content, "Answer 1 with the exact command.");
  assert.equal((gathered as unknown as { text?: string }).text, undefined, "the result never carries conversation text");
  assert.ok(!JSON.stringify(gathered).includes("Answer 1"), "counts only");
});

test("gatherProjectTraces refuses a project with no usable traces (row 2803)", async () => {
  const { home, dataRoot, workspacePath } = await workspace();
  await assert.rejects(() => gatherProjectTraces({ workspacePath, dataRoot, outputPath: join(home, "traces.jsonl"), home }), /No agent traces were found/u);
});

test("the trace split holds every fifth conversation out of the matrix (row 2803)", async () => {
  const { root } = await workspace();
  const source = join(root, "all.jsonl");
  await writeFile(source, Array.from({ length: 10 }, (_, index) => JSON.stringify({ messages: [{ role: "user", content: `q${index}` }, { role: "assistant", content: `a${index}` }] })).join("\n") + "\n");
  const split = await splitTraceFile(source, join(root, "calibration.jsonl"), join(root, "heldout.jsonl"));
  assert.deepEqual(split, { conversations: 8, heldOut: 2, characters: split.characters });
  assert.ok(split.characters > 0);
  const calibration = (await readFile(join(root, "calibration.jsonl"), "utf8")).trim().split("\n");
  const heldOut = (await readFile(join(root, "heldout.jsonl"), "utf8")).trim().split("\n");
  assert.equal(calibration.length, 8);
  assert.equal(heldOut.length, 2);
  assert.ok(heldOut[0]!.includes("q4") && heldOut[1]!.includes("q9"));
});

test("a small trace set still keeps two conversations for the held-out measure (row 2803)", async () => {
  const { root } = await workspace();
  const source = join(root, "tiny.jsonl");
  await writeFile(source, Array.from({ length: 3 }, (_, index) => JSON.stringify({ messages: [{ role: "user", content: `q${index}` }, { role: "assistant", content: `a${index}` }] })).join("\n") + "\n");
  const split = await splitTraceFile(source, join(root, "c.jsonl"), join(root, "h.jsonl"));
  assert.equal(split.conversations, 1);
  assert.equal(split.heldOut, 2);
});

test("the trace split tops up a held-out share too short to score from the longest calibration conversation (row 2803)", async () => {
  const { root } = await workspace();
  const source = join(root, "skewed.jsonl");
  const sizes = [7_000, 1_500, 1_500, 1_500, 10, 1_500, 1_500, 1_500, 1_500];
  await writeFile(source, sizes.map((size, index) => JSON.stringify({ messages: [{ role: "user", content: `q${index} ${"word ".repeat(Math.max(1, Math.floor(size / 5)))}` }, { role: "assistant", content: `a${index}` }] })).join("\n") + "\n");
  const split = await splitTraceFile(source, join(root, "c.jsonl"), join(root, "h.jsonl"));
  const heldOutText = await readFile(join(root, "h.jsonl"), "utf8");
  const calibrationText = await readFile(join(root, "c.jsonl"), "utf8");
  assert.ok(heldOutText.length >= 6_000, `held-out share is long enough to score (got ${heldOutText.length})`);
  assert.ok(calibrationText.length >= 6_000, `calibration share still builds a matrix (got ${calibrationText.length})`);
  assert.equal(split.conversations + split.heldOut, 9, "no conversation is lost or duplicated");
  assert.ok(heldOutText.includes("q4 "), "the every-fifth conversation stays held out");
  assert.ok(heldOutText.includes("q0 "), "the longest calibration conversation moved over");
});

test("measureGgufCalibration removes the candidate file when the comparison fails (row 2803)", async () => {
  const { root } = await workspace();
  const modelPath = join(root, "model.gguf");
  await writeFile(modelPath, Buffer.alloc(128));
  const tracePath = join(root, "traces.jsonl");
  await writeFile(tracePath, Array.from({ length: 10 }, (_, index) => JSON.stringify({ messages: [
    { role: "user", content: `Question ${index} about the project.` },
    { role: "assistant", content: `Answer ${index}: run the command and read the receipt.` },
  ] })).join("\n") + "\n");
  let candidatePath = "";
  await assert.rejects(
    () => measureGgufCalibration({ engine: "/engine", workRoot: join(root, "work"), now: () => 0, runEngine: async (args) => {
      if (args[0] === "imatrix") return { stdout: JSON.stringify({ outputBytes: 64 }), milliseconds: 1 };
      if (args[0] === "quantize") {
        candidatePath = args[args.indexOf("--output") + 1]!;
        await writeFile(candidatePath, Buffer.alloc(64));
        return { stdout: JSON.stringify({ outputBytes: 64, tensorTypes: [], milliseconds: 1 }), milliseconds: 1 };
      }
      throw new Error("compare refused");
    } }, { modelId: "m", modelPath, calibration: { kind: "traces", path: tracePath }, presets: ["Q4_K_M"] }),
    /compare refused/u,
  );
  assert.ok(candidatePath, "the candidate was written before the comparison");
  await assert.rejects(() => stat(candidatePath), /ENOENT/u, "the failed candidate does not stay on disk");
});

test("calibration text is split at a line boundary and the generic corpus is big enough for 12 windows (row 2803)", () => {
  const text = Array.from({ length: 100 }, (_, index) => `Line ${index} of a long calibration text.`).join("\n");
  const parts = splitCalibrationText(text);
  assert.ok(parts.calibration.startsWith("Line 0 "));
  assert.ok(parts.heldOut.startsWith("Line 75 "));
  assert.ok(genericCalibrationText().length > 60_000, "the generic baseline needs several context windows");
});

test("measureGgufCalibration measures every calibration and applies the ranked overrides (rows 2803/2805)", async () => {
  const { root } = await workspace();
  const modelPath = join(root, "model-Q8_0.gguf");
  await writeFile(modelPath, Buffer.alloc(4_096));
  const tracePath = join(root, "traces.jsonl");
  await writeFile(tracePath, Array.from({ length: 10 }, (_, index) => JSON.stringify({ messages: [
    { role: "user", content: `Question ${index} about the project.` },
    { role: "assistant", content: `Answer ${index}: run the command and read the receipt.` },
  ] })).join("\n") + "\n");
  const commands: string[][] = [];
  let clock = 0;
  const report = await measureGgufCalibration({
    engine: "/engine",
    workRoot: join(root, "work"),
    now: () => (clock += 100),
    runEngine: async (args) => {
      commands.push([...args]);
      const command = args[0];
      if (command === "imatrix") return { stdout: JSON.stringify({ object: "orvlet.imatrix", outputBytes: 2_048 }), milliseconds: 1 };
      if (command === "quantize") return { stdout: JSON.stringify({ object: "orvlet.quantize", outputBytes: 1_000, tensorTypes: ["^blk\\.0\\.attn_q\\.weight$=q6_k"], milliseconds: 1 }), milliseconds: 1 };
      if (command === "compare") return { stdout: JSON.stringify({ object: "orvlet.compare", kl: 0.125, referenceTaskScore: 0.6, candidateTaskScore: 0.5, referencePerplexity: 31.5, candidatePerplexity: 33.5, top1Agreement: 0.8, milliseconds: 1 }), milliseconds: 1 };
      if (command === "tensor-ranks") return { stdout: JSON.stringify({ object: "orvlet.tensor-ranks", baseType: "q4_k", upgradeType: "q6_k", sourceBytes: 4_096, baseBytes: 1_000, selectedBytes: 1_050, selectedCount: 2, budgetPercent: 5, tensors: [
        { name: "blk.0.attn_q.weight", rank: 1, bytesBase: 1_000, bytesUpgrade: 1_050, errorBase: 0.02, errorUpgrade: 0.01, gainPerByte: 0.0002, importance: 2, type: "q6_k", pattern: "^blk\\.0\\.attn_q\\.weight$", selected: true },
        { name: "blk.1.ffn_down.weight", rank: 2, bytesBase: 1_000, bytesUpgrade: 1_050, errorBase: 0.02, errorUpgrade: 0.015, gainPerByte: 0.0001, importance: 1, type: "q6_k", pattern: "^blk\\.1\\.ffn_down\\.weight$", selected: true },
      ] }), milliseconds: 1 };
      throw new Error(`unexpected engine command ${command}`);
    },
  }, { modelId: "Qwen3-1.7B-Q8_0", modelPath, calibration: { kind: "traces", path: tracePath }, presets: ["Q4_K_M"], rank: true });
  assert.equal(report.rows.length, 4, "none, generic, traces and ranked rows");
  assert.deepEqual(report.rows.map((row) => row.calibration), ["none", "generic", "traces", "ranked"]);
  assert.equal(report.rows[3]!.kl, 0.125);
  assert.equal(report.rows[3]!.bytes, 1_000);
  assert.equal(report.calibration.kind, "traces");
  assert.equal(report.calibration.conversations, 8);
  assert.equal(report.calibration.heldOut, 2);
  assert.equal(report.rankings.length, 1);
  assert.equal(report.rankings[0]!.selectedCount, 2);
  const rankedQuantize = commands.filter((args) => args[0] === "quantize").at(-1)!;
  assert.ok(rankedQuantize.includes("--imatrix"));
  assert.deepEqual(rankedQuantize.filter((value, index, all) => all[index - 1] === "--tensor-type"), ["^blk\\.0\\.attn_q\\.weight$=q6_k", "^blk\\.1\\.ffn_down\\.weight$=q6_k"]);
  const compares = commands.filter((args) => args[0] === "compare");
  assert.equal(compares.length, 4);
  assert.ok(compares.every((args) => args.includes("--traces") && args[args.indexOf("--traces") + 1]!.endsWith("heldout.jsonl")));
  const imatrix = commands.filter((args) => args[0] === "imatrix");
  assert.equal(imatrix.length, 2, "a generic baseline and the project traces");
  assert.ok(imatrix.some((args) => args.includes("--traces")));
  assert.ok((await stat(report.reportPath!)).size > 0, "the report is written next to the working files");
});

test("measureGgufCalibration refuses a calibration text too short to hold a quarter out (row 2805)", async () => {
  const { root } = await workspace();
  const modelPath = join(root, "model.gguf");
  await writeFile(modelPath, Buffer.alloc(128));
  const textPath = join(root, "short.txt");
  await writeFile(textPath, "too short to measure against.\n");
  await assert.rejects(
    () => measureGgufCalibration({ engine: "/engine", workRoot: join(root, "work"), now: () => 0, runEngine: async () => { throw new Error("must not run"); } },
      { modelId: "m", modelPath, calibration: { kind: "text", path: textPath }, presets: ["Q4_K_M"] }),
    /at least 32,000 characters/u,
  );
});
