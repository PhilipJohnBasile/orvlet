// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/science-workflow.row1488.test.ts
// specs/science-workflows-row1488.md with the real tools of this Mac: Lean 4.31.0 from elan, the
// user's python3 with numpy, the command sandbox (network off). Lock, run, evaluation cases, drift
// refusal, re-run verification (reproduced and not reproduced) and the sandbox's network block.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Writable } from "node:stream";
import { after, before, test } from "node:test";
import { isLightCommandInvocation } from "../src/mcp-serve/invocation.ts";
import { runScienceCommand } from "../src/science-command.ts";
import { gcContent, kmerCounts, parseFasta, reverseComplement, translate } from "../src/science/sequence.ts";
import { evaluateCases, lockDrift, parsePrintAxioms, parseScienceWorkflow } from "../src/science/workflow.ts";

const TOOLCHAIN = "leanprover/lean4:v4.31.0";
const leanInstalled = existsSync(join(homedir(), ".elan/toolchains/leanprover--lean4---v4.31.0/bin/lean"));

let project = "";
const files: Record<string, string> = {
  "proofs/Add.lean": "theorem add_comm_two (a b : Nat) : a + b = b + a := Nat.add_comm a b\ntheorem em_any (p : Prop) : p ∨ ¬p := Classical.em p\n",
  "proofs/Bad.lean": "theorem not_proved : 1 + 1 = 3 := sorry\n",
  "data/seq.fasta": ">s1 test\nATGC\n>s2\nATGGCC\nTAA\n",
  "data/measurements.csv": "value\n3.9\n4.1\n4.6\n",
  "analysis/stats.py":
    "import csv, json, os\nimport numpy as np\nrows = [float(r['value']) for r in csv.DictReader(open('data/measurements.csv'))]\nos.makedirs('out', exist_ok=True)\njson.dump({'mean': round(float(np.mean(rows)), 12), 'n': len(rows)}, open('out/stats.json', 'w'), sort_keys=True)\nprint('n =', len(rows))\n",
  "analysis/noisy.py": "import json, os\nos.makedirs('out', exist_ok=True)\njson.dump({'sample': os.urandom(8).hex()}, open('out/noisy.json', 'w'))\n",
  "refs.bib":
    "@article{jumper2021,\n  title = {Highly accurate protein structure prediction with AlphaFold},\n  author = {Jumper, John and Evans, Richard},\n  journal = {Nature},\n  year = {2021}\n}\n@article{watson1953,\n  title = {Molecular Structure of Nucleic Acids},\n  author = {Watson, James and Crick, Francis},\n  journal = {Nature},\n  year = {1953}\n}\n",
};

const workflow = {
  name: "Launch analysis",
  environment: { lean: { toolchain: TOOLCHAIN }, python: { packages: ["numpy"] } },
  steps: [
    { id: "proof", tool: "lean", file: "proofs/Add.lean", expect: { noSorry: true, axiomFree: ["add_comm_two", "em_any"] } },
    { id: "gc", tool: "sequence", operation: "gc-content", input: "data/seq.fasta", output: "out/gc.json", expect: { json: { file: "out/gc.json", fields: { "records.0.gc": { equals: 0.5 }, "records.1.gc": { equals: 4 / 9, tolerance: 1e-9 } } } } },
    { id: "protein", tool: "sequence", operation: "translate", input: "data/seq.fasta", output: "out/protein.json", expect: { json: { file: "out/protein.json", fields: { "records.1.protein": { equals: "MA*" } } } } },
    { id: "stats", tool: "python", script: "analysis/stats.py", inputs: ["data/measurements.csv"], outputs: ["out/stats.json"], expect: { json: { file: "out/stats.json", fields: { mean: { equals: 4.2, tolerance: 1e-9 }, n: { equals: 3 } } }, includes: ["\"n\": 3"] } },
    { id: "refs", tool: "literature", bib: "refs.bib", query: "protein structure", output: "out/refs.json", expect: { includes: ["jumper2021"] } },
  ],
};

class Capture extends Writable {
  text = "";
  override _write(chunk: Buffer, _encoding: BufferEncoding, done: () => void) {
    this.text += chunk.toString("utf8");
    done();
  }
}

async function cli(...argv: string[]) {
  const stdout = new Capture();
  const stderr = new Capture();
  const code = await runScienceCommand({ argv: [...argv, "--cwd", project], stdout, stderr, env: process.env, cwd: project });
  return { code, stdout: stdout.text, stderr: stderr.text };
}

async function writeProjectFile(path: string, content: string) {
  await mkdir(dirname(join(project, path)), { recursive: true });
  await writeFile(join(project, path), content);
}

before(async () => {
  project = await realpath(await mkdtemp(join(tmpdir(), "orvlet-science-")));
  for (const [path, content] of Object.entries(files)) await writeProjectFile(path, content);
  await writeProjectFile("science/launch.json", JSON.stringify(workflow, null, 2));
});
after(async () => {
  if (project) await rm(project, { recursive: true, force: true });
});

test("orvlet science is a light command (no agent runtime is loaded)", () => {
  assert.equal(isLightCommandInvocation(["science", "run", "w.json"]), true);
});

test("sequence operations give known answers", () => {
  const records = parseFasta(files["data/seq.fasta"]!);
  assert.deepEqual(records.map((record) => [record.id, record.sequence]), [["s1", "ATGC"], ["s2", "ATGGCCTAA"]]);
  assert.equal(gcContent("ATGC").gc, 0.5);
  assert.equal(reverseComplement("ATGGCC"), "GGCCAT");
  assert.equal(translate("ATGGCCTAA"), "MA*");
  assert.equal(translate("ATGNNN"), "MX");
  assert.deepEqual(kmerCounts("ATATA", 2), [["AT", 2], ["TA", 2]]);
  assert.throws(() => parseFasta("ATGC"), /before its first > header/u);
});

test("evaluation cases and Lean's #print axioms output", () => {
  assert.deepEqual(parsePrintAxioms("'a' does not depend on any axioms\n'b' depends on axioms: [sorryAx]\n'c' depends on axioms: [propext, Classical.choice, Quot.sound]\n"), {
    a: [],
    b: ["sorryAx"],
    c: ["propext", "Classical.choice", "Quot.sound"],
  });
  const cases = evaluateCases({ noSorry: true, axiomFree: ["b", "z"] }, { exitCode: 0, stdout: "x.lean:1:8: warning: declaration uses `sorry`", mainOutput: null, jsonFile: null, axioms: { b: ["sorryAx"] } });
  assert.deepEqual(cases.map((result) => [result.case, result.passed]), [["exitCode", true], ["noSorry", false], ["axiomFree:b", false], ["axiomFree:z", false]]);
  assert.throws(() => parseScienceWorkflow(JSON.stringify({ ...workflow, steps: [{ ...workflow.steps[0], file: "../outside.lean" }] })), /not valid/u);
  assert.throws(() => parseScienceWorkflow(JSON.stringify({ ...workflow, extra: true })), /not valid/u);
});

test("lock records Lean, Python, numpy and every input; run passes every case; verify reproduces", { skip: !leanInstalled && "Lean 4.31.0 is not installed" }, async () => {
  const locked = await cli("lock", "science/launch.json");
  assert.equal(locked.code, 0, locked.stderr);
  const lock = JSON.parse(await readFile(join(project, "science/launch.lock.json"), "utf8"));
  assert.equal(lock.environment.lean.toolchain, TOOLCHAIN);
  assert.match(lock.environment.lean.version, /^Lean \(version 4\.31\.0/u);
  assert.match(lock.environment.python.version, /^Python 3\./u);
  assert.match(lock.environment.python.packages.numpy, /^\d+\.\d+/u);
  assert.deepEqual(Object.keys(lock.inputs), ["analysis/stats.py", "data/measurements.csv", "data/seq.fasta", "proofs/Add.lean", "refs.bib"]);

  const ran = await cli("run", "science/launch.json", "--json");
  assert.equal(ran.code, 0, ran.stdout + ran.stderr);
  const { runFolder, manifest } = JSON.parse(ran.stdout);
  assert.equal(manifest.passed, true);
  assert.deepEqual(manifest.steps.map((step: { id: string; passed: boolean }) => [step.id, step.passed]), [["proof", true], ["gc", true], ["protein", true], ["stats", true], ["refs", true]]);
  const proof = manifest.steps[0];
  assert.deepEqual(proof.cases.map((result: { case: string }) => result.case), ["exitCode", "noSorry", "axiomFree:add_comm_two", "axiomFree:em_any"]);
  assert.match(await readFile(join(runFolder, "proof.log"), "utf8"), /'em_any' depends on axioms: \[propext, Classical\.choice, Quot\.sound\]/u);
  assert.deepEqual(JSON.parse(await readFile(join(runFolder, "work/out/stats.json"), "utf8")), { mean: 4.2, n: 3 });
  assert.match(manifest.steps[3].outputs["out/stats.json"], /^[0-9a-f]{64}$/u);
  assert.equal(JSON.parse(await readFile(join(runFolder, "work/out/refs.json"), "utf8")).results[0].key, "jumper2021");
  assert.equal(await readFile(join(project, "proofs/Add.lean"), "utf8"), files["proofs/Add.lean"], "the user's proof file is unchanged");

  const runId = manifest.runId as string;
  const verified = await cli("verify", runId, "--json");
  assert.equal(verified.code, 0, verified.stdout + verified.stderr);
  const report = JSON.parse(verified.stdout);
  assert.equal(report.reproduced, true);
  assert.notEqual(report.verifiedBy, runId);
  assert.deepEqual(JSON.parse(await readFile(join(runFolder, "verification.json"), "utf8")).reproduced, true);
});

test("drift: a changed input or package version is refused until re-locked", { skip: !leanInstalled && "Lean 4.31.0 is not installed" }, async () => {
  assert.equal((await cli("lock", "science/launch.json")).code, 0);
  await writeProjectFile("data/measurements.csv", "value\n3.9\n4.1\n4.7\n");
  const changed = await cli("run", "science/launch.json");
  assert.equal(changed.code, 1);
  assert.match(changed.stderr, /The input data\/measurements\.csv changed since it was locked\./u);
  await writeProjectFile("data/measurements.csv", files["data/measurements.csv"]!);
  const lockPath = join(project, "science/launch.lock.json");
  const lock = JSON.parse(await readFile(lockPath, "utf8"));
  const installed = lock.environment.python.packages.numpy;
  lock.environment.python.packages.numpy = "0.0.1";
  await writeFile(lockPath, JSON.stringify(lock));
  const drifted = await cli("run", "science/launch.json");
  assert.equal(drifted.code, 1);
  assert.match(drifted.stderr, new RegExp(`The Python package numpy drifted: locked 0\\.0\\.1, now ${installed.replaceAll(".", "\\.")}\\.`, "u"));
  assert.match(drifted.stderr, /Re-lock deliberately/u);
  assert.equal((await cli("lock", "science/launch.json")).code, 0);
  assert.equal((await cli("run", "science/launch.json")).code, 0);
});

test("a proof with sorry fails its cases; a missing toolchain names how to install it", { skip: !leanInstalled && "Lean 4.31.0 is not installed" }, async () => {
  await writeProjectFile(
    "science/bad.json",
    JSON.stringify({ name: "Bad proof", environment: { lean: { toolchain: TOOLCHAIN } }, steps: [{ id: "proof", tool: "lean", file: "proofs/Bad.lean", expect: { noSorry: true, axiomFree: ["not_proved"] } }] }),
  );
  assert.equal((await cli("lock", "science/bad.json")).code, 0);
  const ran = await cli("run", "science/bad.json", "--json");
  assert.equal(ran.code, 2, "a failing case fails the run");
  const step = JSON.parse(ran.stdout).manifest.steps[0];
  assert.equal(step.exitCode, 0, "Lean itself accepts a file with sorry");
  assert.deepEqual(step.cases.map((result: { case: string; passed: boolean }) => [result.case, result.passed]), [["exitCode", true], ["noSorry", false], ["axiomFree:not_proved", false]]);
  assert.match(step.cases[2].detail, /depends on sorryAx/u);

  await writeProjectFile("science/missing.json", JSON.stringify({ name: "Missing", environment: { lean: { toolchain: "leanprover/lean4:v9.9.9" } }, steps: [{ id: "proof", tool: "lean", file: "proofs/Add.lean" }] }));
  const missing = await cli("lock", "science/missing.json");
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /not installed\. Install it with: elan toolchain install leanprover\/lean4:v9\.9\.9/u);
  assert.equal(existsSync(join(homedir(), ".elan/toolchains/leanprover--lean4---v9.9.9")), false, "nothing was downloaded");
});

test("verify reports a non-deterministic step as not reproduced", async () => {
  await writeProjectFile("science/noisy.json", JSON.stringify({ name: "Noisy", steps: [{ id: "noise", tool: "python", script: "analysis/noisy.py", outputs: ["out/noisy.json"] }] }));
  assert.equal((await cli("lock", "science/noisy.json")).code, 0);
  const ran = await cli("run", "science/noisy.json", "--json");
  assert.equal(ran.code, 0, ran.stderr);
  const runId = JSON.parse(ran.stdout).manifest.runId as string;
  const verified = await cli("verify", runId, "--json");
  assert.equal(verified.code, 3);
  const report = JSON.parse(verified.stdout);
  assert.equal(report.reproduced, false);
  assert.deepEqual(report.differences.map((difference: { step: string; file: string }) => [difference.step, difference.file]), [["noise", "out/noisy.json"]]);
});

test("steps run with network off and cannot write outside their work folder", async () => {
  const server = createServer((socket) => socket.end("hello"));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const outside = join(project, "outside.txt");
    await writeProjectFile(
      "analysis/escape.py",
      `import json, os, socket\nresult = {}\ntry:\n    socket.create_connection(("127.0.0.1", ${port}), timeout=3).close()\n    result["network"] = "connected"\nexcept OSError:\n    result["network"] = "blocked"\ntry:\n    open(${JSON.stringify(outside)}, "w").write("x")\n    result["outside"] = "written"\nexcept OSError:\n    result["outside"] = "refused"\nos.makedirs("out", exist_ok=True)\njson.dump(result, open("out/escape.json", "w"), sort_keys=True)\n`,
    );
    await writeProjectFile(
      "science/escape.json",
      JSON.stringify({ name: "Escape", steps: [{ id: "escape", tool: "python", script: "analysis/escape.py", outputs: ["out/escape.json"], expect: { json: { file: "out/escape.json", fields: { network: { equals: "blocked" }, outside: { equals: "refused" } } } } }] }),
    );
    assert.equal((await cli("lock", "science/escape.json")).code, 0);
    const ran = await cli("run", "science/escape.json", "--json");
    const { runFolder, manifest } = JSON.parse(ran.stdout);
    assert.deepEqual(JSON.parse(await readFile(join(runFolder, "work/out/escape.json"), "utf8")), { network: "blocked", outside: "refused" });
    assert.equal(manifest.passed, true);
    assert.equal(existsSync(outside), false);
  } finally {
    server.close();
  }
});

test("lockDrift names the workflow, inputs and tools that changed", () => {
  const locked = { version: 1 as const, workflow: "w.json", workflowSha256: "a", orvletVersion: "x", inputs: { "a.csv": "1" }, environment: { lean: { toolchain: "t:1", version: "Lean 1" } } };
  assert.deepEqual(lockDrift(locked, { version: 1, workflow: "w.json", workflowSha256: "b", inputs: { "a.csv": "2", "b.csv": "3" }, environment: { lean: { toolchain: "t:1", version: "Lean 2" } } }), [
    "The workflow file changed since it was locked.",
    "The input a.csv changed since it was locked.",
    "The input b.csv is not in the lock.",
    "Lean drifted: locked t:1 (Lean 1), now t:1 (Lean 2).",
  ]);
});
