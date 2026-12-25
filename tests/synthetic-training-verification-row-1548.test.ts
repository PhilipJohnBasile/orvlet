import assert from "node:assert/strict";
import { access, chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { findExecutableOnPath } from "../packages/shared/src/external-agents-node.ts";
import { syntheticTrainingExportManifestSchema, syntheticTrainingRunSchema, type SyntheticTrainingRecipeDraft } from "../packages/shared/src/train-and-export/syntheticRecipesV153Row1421.ts";
import { SyntheticRecipeStoreV153Row1421 } from "../packages/desktop/src/main/training/syntheticRecipeStoreV153Row1421.ts";
import { boundedVerifierRunner, createSyntheticVerifierExecutorV153Row1548, syntheticVerificationSubject, type SyntheticVerifierExecutorOptions, type SyntheticVerifierRunner } from "../packages/desktop/src/main/training/syntheticVerifierV153Row1548.ts";

// These tests run the real verifier executor against the python3 and node installed on this Mac,
// plus shell wrappers around them that inject no-op, timeout and malformed-output faults.
const realPython = await findExecutableOnPath("python3");
const realNode = await findExecutableOnPath("node");

const pythonRecipe: SyntheticTrainingRecipeDraft = {
  title: "Python repairs",
  systemPrompt: "Return one corrected Python function.",
  promptTemplate: "Fix {{seed}}. Example {{sampleIndex}}.",
  difficulty: "easy",
  outputMapping: { format: "completions", promptField: "prompt", responseField: "completion" },
  temperature: 0.2,
  maxOutputTokens: 128,
  verifier: { id: "python-syntax", requireConstrainedDecode: false },
};

let requestCounter = 0;
const requestId = () => `00000000-0000-4000-8000-${String(++requestCounter).padStart(12, "0")}`;

async function harness(options: { readonly path: string; readonly responses: readonly string[]; readonly recipe?: SyntheticTrainingRecipeDraft; readonly constrainedDecode?: boolean; readonly timeoutMs?: number; readonly runner?: SyntheticVerifierRunner; readonly sandbox?: SyntheticVerifierExecutorOptions["sandbox"] }) {
  const root = await mkdtemp(join(tmpdir(), "orvlet-row1548-"));
  const verifier = createSyntheticVerifierExecutorV153Row1548({ env: () => ({ PATH: options.path }), timeoutMs: options.timeoutMs ?? 10_000, ...(options.runner ? { runner: options.runner } : {}), ...(options.sandbox ? { sandbox: options.sandbox } : {}) });
  let index = 0;
  const store = new SyntheticRecipeStoreV153Row1421(root, {
    async generate(request) {
      return { modelId: request.modelId, text: options.responses[index++]!, ...(options.constrainedDecode !== undefined ? { constrainedDecode: options.constrainedDecode } : {}) };
    },
  }, Date.now, verifier);
  const saved = await store.save({ recipe: options.recipe ?? pythonRecipe });
  const generated = await store.generate({
    requestId: requestId(), recipeId: saved.recipe.id, recipeSHA256: saved.recipeSHA256, modelId: "models/local",
    seed: "an off-by-one bug", sampleCount: options.responses.length, signal: new AbortController().signal,
  });
  let run = generated.run;
  for (const sample of run.samples) run = await store.review({ runId: run.id, sampleId: sample.id, review: "accepted" });
  return { root, store, run, cleanup: () => rm(root, { recursive: true, force: true }) };
}

async function wrapper(directory: string, name: string, body: string) {
  const path = join(directory, name);
  await writeFile(path, `#!/bin/sh\n${body}\n`, { mode: 0o700 });
  await chmod(path, 0o700);
}

const latest = (run: { samples: readonly { verifications?: readonly { outcome: string; reason?: string }[] }[] }) =>
  run.samples.map((sample) => { const record = sample.verifications?.at(-1); return record ? `${record.outcome}${record.reason ? `:${record.reason}` : ""}` : "none"; });

test("subject selection uses one fenced block or the whole response and refuses several blocks", () => {
  assert.deepEqual(syntheticVerificationSubject("x = 1\n"), { text: "x = 1\n" });
  assert.deepEqual(syntheticVerificationSubject("Here:\n```python\nx = 1\n```\nDone."), { text: "x = 1\n" });
  assert.deepEqual(syntheticVerificationSubject("```\na\n```\n```\nb\n```"), { ambiguous: true });
});

test("real python3 verifier: passes, failures and ambiguity are judged; only verified accepted samples are exported", { skip: !realPython }, async () => {
  const valid = "def add(a, b):\n    return a + b\n";
  const fenced = "Corrected:\n```python\ndef sub(a, b):\n    return a - b\n```\n";
  const broken = "def add(a, b)\n    return a + b\n";
  const ambiguous = "```python\nx = 1\n```\n```python\ny = 2\n```\n";
  const executesIfRun = "import os\nos.makedirs('/tmp/orvlet-row1548-should-not-exist')\n";
  const temp = await harness({ path: process.env.PATH ?? "", responses: [valid, fenced, broken, ambiguous, executesIfRun] });
  try {
    await assert.rejects(temp.store.exportAccepted(temp.run.id), /No accepted sample passed/u);
    const verified = await temp.store.verify({ runId: temp.run.id, signal: new AbortController().signal });
    assert.deepEqual(latest(verified), ["passed", "passed", "failed", "unjudged:ambiguous-sample", "passed"]);
    const passed = verified.samples[0]!.verifications![0]!;
    assert.equal(passed.toolchain?.command, "python3");
    assert.match(passed.toolchain?.version ?? "", /^Python 3\./u);
    assert.match(passed.toolchain?.sha256 ?? "", /^[0-9a-f]{64}$/u);
    assert.deepEqual(passed.controls, { positive: "passed", negative: "failed" });
    assert.match(verified.samples[2]!.verifications![0]!.diagnostic ?? "", /SyntaxError/u);
    // The harness compiles only: the code that would create a directory was never executed.
    await assert.rejects(readFile("/tmp/orvlet-row1548-should-not-exist"), /ENOENT/u);

    const handoff = await temp.store.exportAccepted(verified.id);
    assert.equal(handoff.acceptedCount, 3);
    const jsonl = (await readFile(handoff.jsonlPath, "utf8")).trimEnd().split("\n").map((line) => JSON.parse(line) as { completion: string });
    assert.deepEqual(jsonl.map((record) => record.completion), [valid, fenced, executesIfRun]);
    const manifest = syntheticTrainingExportManifestSchema.parse(JSON.parse(await readFile(handoff.manifestPath, "utf8")) as unknown);
    assert.deepEqual(manifest.excluded, { failed: 1, unjudged: 1 });
    assert.deepEqual(manifest.verificationScope, { verifierId: "python-syntax", establishes: "parses-in-declared-toolchain", repairClaim: false });
    assert.ok(manifest.samples.every((sample) => sample.verification?.outcome === "passed"));
    await temp.store.verifyExport({ id: handoff.id, jsonlPath: handoff.jsonlPath, jsonlSHA256: handoff.jsonlSHA256, manifestSHA256: handoff.manifestSHA256 });

    // Failed and unjudged records are retained in the persisted run, and a re-run appends rather than replaces.
    const reverified = await temp.store.verify({ runId: temp.run.id, signal: new AbortController().signal });
    assert.ok(reverified.samples.every((sample) => sample.verifications?.length === 2));
    const persisted = syntheticTrainingRunSchema.parse(JSON.parse(await readFile(join(temp.root, "runs", `${temp.run.id}.json`), "utf8")) as unknown);
    assert.deepEqual(persisted.samples[2]!.verifications!.map((record) => record.outcome), ["failed", "failed"]);
    assert.deepEqual(persisted.samples[3]!.verifications!.map((record) => record.reason), ["ambiguous-sample", "ambiguous-sample"]);
  } finally {
    await temp.cleanup();
  }
});

test("real node verifier judges JavaScript positive and negative samples", { skip: !realNode }, async () => {
  const temp = await harness({
    path: process.env.PATH ?? "",
    recipe: { ...pythonRecipe, title: "JS repairs", verifier: { id: "javascript-syntax", requireConstrainedDecode: false } },
    responses: ["const total = [1, 2].reduce((a, b) => a + b, 0);\n", "const total = [1, 2].reduce((a, b) => a + , 0);\n", "process.exit(3);\n"],
  });
  try {
    const verified = await temp.store.verify({ runId: temp.run.id, signal: new AbortController().signal });
    assert.deepEqual(latest(verified), ["passed", "failed", "passed"]);
    assert.match(verified.samples[0]!.verifications![0]!.toolchain?.version ?? "", /^Node\.js v\d+/u);
    assert.match(verified.samples[1]!.verifications![0]!.diagnostic ?? "", /SyntaxError/u);
  } finally {
    await temp.cleanup();
  }
});

test("a missing compiler leaves every sample unjudged and nothing can be exported", async () => {
  const empty = await mkdtemp(join(tmpdir(), "orvlet-row1548-empty-path-"));
  const temp = await harness({ path: empty, responses: ["x = 1\n", "y = 2\n"] });
  try {
    const verified = await temp.store.verify({ runId: temp.run.id, signal: new AbortController().signal });
    assert.deepEqual(latest(verified), ["unjudged:toolchain-missing", "unjudged:toolchain-missing"]);
    assert.equal(verified.samples[0]!.verifications![0]!.toolchain, undefined);
    await assert.rejects(temp.store.exportAccepted(verified.id), /No accepted sample passed/u);
  } finally {
    await temp.cleanup();
    await rm(empty, { recursive: true, force: true });
  }
});

test("a no-op verifier that passes everything fails its negative control and judges nothing", async () => {
  const bin = await mkdtemp(join(tmpdir(), "orvlet-row1548-noop-"));
  await wrapper(bin, "python3", `cat > /dev/null\nprintf '%s\\n' '{"orvletVerifier":1,"ok":true,"version":"Python 0.0-noop"}'`);
  const temp = await harness({ path: bin, responses: ["def broken(:\n", "x = 1\n"] });
  try {
    const verified = await temp.store.verify({ runId: temp.run.id, signal: new AbortController().signal });
    assert.deepEqual(latest(verified), ["unjudged:controls-failed", "unjudged:controls-failed"]);
    assert.deepEqual(verified.samples[0]!.verifications![0]!.controls, { positive: "passed", negative: "passed" });
    await assert.rejects(temp.store.exportAccepted(verified.id), /No accepted sample passed/u);
  } finally {
    await temp.cleanup();
    await rm(bin, { recursive: true, force: true });
  }
});

test("timeouts and malformed verifier output stay unjudged while the controls and other samples are judged", { skip: !realPython }, async () => {
  const bin = await mkdtemp(join(tmpdir(), "orvlet-row1548-faults-"));
  await wrapper(bin, "python3", [
    "input=$(cat)",
    `case "$input" in *ORVLET_SLOW*) sleep 30;; *ORVLET_GARBAGE*) echo 'not a verifier result'; exit 0;; *ORVLET_CRASH*) echo 'Segmentation fault' >&2; exit 139;; esac`,
    `printf '%s\\n' "$input" | exec ${realPython!} "$@"`,
  ].join("\n"));
  const temp = await harness({ path: bin, timeoutMs: 1_500, responses: ["x = 1  # ORVLET_SLOW\n", "y = 2  # ORVLET_GARBAGE\n", "z = 3  # ORVLET_CRASH\n", "w = 4\n"] });
  try {
    const started = Date.now();
    const verified = await temp.store.verify({ runId: temp.run.id, signal: new AbortController().signal });
    assert.ok(Date.now() - started < 15_000, "the slow verifier process was killed at its bound");
    assert.deepEqual(latest(verified), ["unjudged:timeout", "unjudged:malformed-output", "unjudged:malformed-output", "passed"]);
    assert.match(verified.samples[2]!.verifications![0]!.diagnostic ?? "", /status 139/u);
    const handoff = await temp.store.exportAccepted(verified.id);
    assert.equal(handoff.acceptedCount, 1);
    const manifest = syntheticTrainingExportManifestSchema.parse(JSON.parse(await readFile(handoff.manifestPath, "utf8")) as unknown);
    assert.deepEqual(manifest.excluded, { failed: 0, unjudged: 3 });
  } finally {
    await temp.cleanup();
    await rm(bin, { recursive: true, force: true });
  }
});

test("a recipe that requires constrained decoding leaves unconstrained samples unjudged", { skip: !realPython }, async () => {
  const recipe = { ...pythonRecipe, verifier: { id: "python-syntax" as const, requireConstrainedDecode: true } };
  const absent = await harness({ path: process.env.PATH ?? "", recipe, responses: ["x = 1\n"] });
  const applied = await harness({ path: process.env.PATH ?? "", recipe, responses: ["x = 1\n"], constrainedDecode: true });
  try {
    assert.equal(absent.run.samples[0]!.constrainedDecode, false);
    assert.deepEqual(latest(await absent.store.verify({ runId: absent.run.id, signal: new AbortController().signal })), ["unjudged:constrained-decode-absent"]);
    await assert.rejects(absent.store.exportAccepted(absent.run.id), /No accepted sample passed/u);
    assert.deepEqual(latest(await applied.store.verify({ runId: applied.run.id, signal: new AbortController().signal })), ["passed"]);
  } finally {
    await absent.cleanup();
    await applied.cleanup();
  }
});

test("a recipe without a verifier keeps the row-1421 export behavior and refuses verification", async () => {
  const { verifier: _verifier, ...plain } = pythonRecipe;
  const temp = await harness({ path: "", recipe: plain, responses: ["anything\n"] });
  try {
    await assert.rejects(temp.store.verify({ runId: temp.run.id, signal: new AbortController().signal }), /declares no verifier/u);
    const handoff = await temp.store.exportAccepted(temp.run.id);
    assert.equal(handoff.acceptedCount, 1);
    const manifest = syntheticTrainingExportManifestSchema.parse(JSON.parse(await readFile(handoff.manifestPath, "utf8")) as unknown);
    assert.equal(manifest.excluded, undefined);
    assert.equal(manifest.verificationScope, undefined);
    assert.equal(manifest.samples[0]!.verification, undefined);
  } finally {
    await temp.cleanup();
  }
});

test("a verification record appended after export invalidates the export's provenance", { skip: !realPython }, async () => {
  const temp = await harness({ path: process.env.PATH ?? "", responses: ["x = 1\n"] });
  try {
    await temp.store.verify({ runId: temp.run.id, signal: new AbortController().signal });
    const handoff = await temp.store.exportAccepted(temp.run.id);
    await temp.store.verify({ runId: temp.run.id, signal: new AbortController().signal });
    await assert.rejects(temp.store.verifyExport({ id: handoff.id, jsonlPath: handoff.jsonlPath, jsonlSHA256: handoff.jsonlSHA256, manifestSHA256: handoff.manifestSHA256 }), /no longer matches/u);
  } finally {
    await temp.cleanup();
  }
});

const executeSandboxAvailable = process.platform === "darwin" || process.platform === "linux";
const executePythonRecipe: SyntheticTrainingRecipeDraft = { ...pythonRecipe, verifier: { id: "python-execute", requireConstrainedDecode: false } };
const executeNodeRecipe: SyntheticTrainingRecipeDraft = { ...pythonRecipe, verifier: { id: "javascript-execute", requireConstrainedDecode: false } };
const exists = (path: string) => access(path).then(() => true, () => false);

test("python-execute really runs each sample inside the command sandbox; runtime errors fail and escapes are denied", { skip: !realPython || !executeSandboxAvailable }, async () => {
  const escapeDirectory = join(tmpdir(), `orvlet-row1548-escape-${process.pid}`);
  const ok = "total = sum(range(5))\nassert total == 10\n";
  const runtimeError = "raise ValueError('boom from the sample')\n";
  const assertionFails = "assert 1 + 1 == 3, 'math is wrong'\n";
  const escape = `import os\nos.makedirs(${JSON.stringify(escapeDirectory)})\n`;
  const syntaxOnlyWouldPass = "x = undefined_name_that_is_never_defined\n";
  const temp = await harness({ path: process.env.PATH ?? "", recipe: executePythonRecipe, responses: [ok, runtimeError, assertionFails, escape, syntaxOnlyWouldPass] });
  try {
    const verified = await temp.store.verify({ runId: temp.run.id, signal: new AbortController().signal });
    assert.deepEqual(latest(verified), ["passed", "failed", "failed", "failed", "failed"]);
    assert.equal(await exists(escapeDirectory), false, "a write outside the scratch folder must be denied");
    const passed = verified.samples[0]!.verifications![0]!;
    assert.equal(passed.execution?.mode, "read-only");
    assert.equal(passed.execution?.network, "off");
    assert.equal(passed.execution?.confinementProbe, "write-denied");
    assert.equal(passed.execution?.exitCode, 0);
    assert.deepEqual(passed.controls, { positive: "passed", negative: "failed" });
    assert.match(verified.samples[1]!.verifications![0]!.diagnostic ?? "", /ValueError: boom from the sample/u);
    assert.match(verified.samples[3]!.verifications![0]!.diagnostic ?? "", /PermissionError|Operation not permitted|Read-only/iu);
    assert.match(verified.samples[4]!.verifications![0]!.diagnostic ?? "", /NameError/u);
    const handoff = await temp.store.exportAccepted(temp.run.id);
    const lines = (await readFile(handoff.jsonlPath, "utf8")).trimEnd().split("\n");
    assert.equal(lines.length, 1);
    const manifest = syntheticTrainingExportManifestSchema.parse(JSON.parse(await readFile(handoff.manifestPath, "utf8")));
    assert.deepEqual(manifest.verificationScope, { verifierId: "python-execute", establishes: "runs-to-completion-in-sandbox", repairClaim: false });
    assert.deepEqual(manifest.excluded, { failed: 4, unjudged: 0 });
  } finally {
    await rm(escapeDirectory, { recursive: true, force: true });
    await temp.cleanup();
  }
});

test("javascript-execute runs samples in the sandbox: throws and denied writes fail, a runaway loop is unjudged", { skip: !realNode || !executeSandboxAvailable }, async () => {
  const escapeFile = join(tmpdir(), `orvlet-row1548-escape-${process.pid}.txt`);
  const temp = await harness({
    path: process.env.PATH ?? "", recipe: executeNodeRecipe, timeoutMs: 2_000,
    responses: [
      "const total = [1, 2, 3].reduce((a, b) => a + b, 0);\nif (total !== 6) throw new Error('bad');\n",
      "throw new Error('sample failed on purpose');\n",
      `require('node:fs').writeFileSync(${JSON.stringify(escapeFile)}, 'x');\n`,
      "while (true) {}\n",
    ],
  });
  try {
    const verified = await temp.store.verify({ runId: temp.run.id, signal: new AbortController().signal });
    assert.deepEqual(latest(verified), ["passed", "failed", "failed", "unjudged:timeout"]);
    assert.equal(await exists(escapeFile), false);
    assert.match(verified.samples[1]!.verifications![0]!.diagnostic ?? "", /sample failed on purpose/u);
    assert.equal(verified.samples[0]!.verifications![0]!.toolchain?.command, "node");
  } finally {
    await rm(escapeFile, { force: true });
    await temp.cleanup();
  }
});

test("executing verifiers never run code without a sandbox, and a sandbox that does not deny the probe judges nothing", { skip: !realPython || !executeSandboxAvailable }, async () => {
  const none = await harness({ path: process.env.PATH ?? "", recipe: executePythonRecipe, responses: ["print('hi')\n"], sandbox: async () => undefined });
  try {
    const verified = await none.store.verify({ runId: none.run.id, signal: new AbortController().signal });
    assert.deepEqual(latest(verified), ["unjudged:sandbox-unavailable"]);
    await assert.rejects(none.store.exportAccepted(none.run.id), /No accepted sample passed/u);
  } finally {
    await none.cleanup();
  }
  // A runner that strips the sandbox prefix emulates a no-op sandbox: the probe's write succeeds.
  const unconfined: SyntheticVerifierRunner = {
    run(input) {
      const toolchain = input.args.findIndex((argument) => /(?:^|\/)(?:python3(?:\.\d+)?|node)$/u.test(argument));
      return boundedVerifierRunner.run({ ...input, executable: input.args[toolchain]!, args: input.args.slice(toolchain + 1) });
    },
  };
  const noop = await harness({ path: process.env.PATH ?? "", recipe: executePythonRecipe, responses: ["print('hi')\n"], runner: unconfined });
  try {
    const verified = await noop.store.verify({ runId: noop.run.id, signal: new AbortController().signal });
    assert.deepEqual(latest(verified), ["unjudged:sandbox-unavailable"]);
    assert.match(verified.samples[0]!.verifications![0]!.diagnostic ?? "", /did not deny a write/u);
  } finally {
    await noop.cleanup();
  }
});

test("cancelling verification persists an unjudged cancelled record for the sample in flight and no more", { skip: !realPython || !executeSandboxAvailable }, async () => {
  const temp = await harness({
    path: process.env.PATH ?? "", recipe: executePythonRecipe,
    responses: ["print('first')\n", "import time\ntime.sleep(60)\n", "print('never reached')\n"],
  });
  try {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error("User cancelled verification.")), 3_000);
    await assert.rejects(temp.store.verify({ runId: temp.run.id, signal: controller.signal }), /cancelled/iu);
    const persisted = await temp.store.loadRun(temp.run.id);
    assert.deepEqual(latest(persisted), ["passed", "unjudged:cancelled", "none"]);
    const cancelled = persisted.samples[1]!.verifications![0]!;
    assert.equal(cancelled.responseSHA256, persisted.samples[1]!.responseSHA256);
    assert.deepEqual(cancelled.controls, { positive: "passed", negative: "failed" });
    assert.equal(cancelled.toolchain?.command, "python3");
    await assert.rejects(temp.store.exportAccepted(temp.run.id).then(async (handoff) => {
      const lines = (await readFile(handoff.jsonlPath, "utf8")).trimEnd().split("\n");
      assert.equal(lines.length, 1);
      throw new Error("exported-one");
    }), /exported-one/u);
  } finally {
    await temp.cleanup();
  }
});

const brokenInput = "total = undefined_name_that_is_never_defined + 1\n";
const repairRecipe: SyntheticTrainingRecipeDraft = {
  ...executePythonRecipe,
  title: "Python execution repairs",
  promptTemplate: "Repair this program so it runs ({{seed}} #{{sampleIndex}}):\n{{broken}}",
  repair: { brokenInput },
};

test("repair recipes need an executing verifier and a {{broken}} placeholder", async () => {
  const { syntheticTrainingRecipeDraftSchema, renderSyntheticTrainingPrompt } = await import("../packages/shared/src/train-and-export/syntheticRecipesV153Row1421.ts");
  assert.equal(syntheticTrainingRecipeDraftSchema.safeParse(repairRecipe).success, true);
  assert.equal(syntheticTrainingRecipeDraftSchema.safeParse({ ...repairRecipe, verifier: { id: "python-syntax", requireConstrainedDecode: false } }).success, false);
  assert.equal(syntheticTrainingRecipeDraftSchema.safeParse({ ...repairRecipe, verifier: undefined }).success, false);
  assert.equal(syntheticTrainingRecipeDraftSchema.safeParse({ ...repairRecipe, promptTemplate: "Repair {{seed}}" }).success, false);
  assert.equal(syntheticTrainingRecipeDraftSchema.safeParse({ ...executePythonRecipe, promptTemplate: "Repair {{broken}}" }).success, false);
  assert.match(renderSyntheticTrainingPrompt(repairRecipe, "seed", 1), /undefined_name_that_is_never_defined/u);
});

test("a verified repair needs the broken input to fail and the repaired output to pass the same execute verifier", { skip: !realPython || !executeSandboxAvailable }, async () => {
  const repaired = "total = 1 + 1\nassert total == 2\n";
  const stillBroken = "total = also_undefined + 1\n";
  const temp = await harness({ path: process.env.PATH ?? "", recipe: repairRecipe, responses: [repaired, stillBroken] });
  try {
    assert.match(temp.run.samples[0]!.prompt, /undefined_name_that_is_never_defined/u);
    const verified = await temp.store.verify({ runId: temp.run.id, signal: new AbortController().signal });
    assert.deepEqual(latest(verified), ["passed", "failed"]);
    const proof = verified.samples[0]!.verifications![0]!.repair!;
    const { createHash } = await import("node:crypto");
    assert.equal(proof.brokenSHA256, createHash("sha256").update(brokenInput).digest("hex"));
    assert.equal(proof.broken.outcome, "failed");
    assert.equal(proof.broken.exitCode, 1);
    assert.match(proof.broken.diagnostic ?? "", /NameError/u);
    // The syntax validator accepts the same input that really fails when executed.
    assert.deepEqual(proof.syntaxComparison, { verifierId: "python-syntax", outcome: "passed" });
    const handoff = await temp.store.exportAccepted(temp.run.id);
    const manifest = syntheticTrainingExportManifestSchema.parse(JSON.parse(await readFile(handoff.manifestPath, "utf8")));
    assert.deepEqual(manifest.verificationScope, {
      verifierId: "python-execute", establishes: "runs-to-completion-in-sandbox", repairClaim: true, repairBrokenSHA256: proof.brokenSHA256,
    });
    assert.equal(manifest.samples.length, 1);
    assert.deepEqual(manifest.excluded, { failed: 1, unjudged: 0 });
    await temp.store.verifyExport({ id: handoff.id, jsonlPath: handoff.jsonlPath, jsonlSHA256: handoff.jsonlSHA256, manifestSHA256: handoff.manifestSHA256 });
  } finally {
    await temp.cleanup();
  }
});

test("a broken input that does not fail yields no verified repair and no export, and no repair claim", { skip: !realPython || !executeSandboxAvailable }, async () => {
  const notBroken = { ...repairRecipe, repair: { brokenInput: "print('this already works')\n" } };
  const temp = await harness({ path: process.env.PATH ?? "", recipe: notBroken, responses: ["print('fixed')\n"] });
  try {
    const verified = await temp.store.verify({ runId: temp.run.id, signal: new AbortController().signal });
    assert.deepEqual(latest(verified), ["passed"]);
    const proof = verified.samples[0]!.verifications![0]!.repair!;
    assert.equal(proof.broken.outcome, "passed");
    assert.equal(proof.syntaxComparison.outcome, "passed");
    await assert.rejects(temp.store.exportAccepted(temp.run.id), /No accepted sample passed/u);
  } finally {
    await temp.cleanup();
  }
});

test("a broken input that cannot be judged leaves the repair unverified", { skip: !realPython || !executeSandboxAvailable }, async () => {
  const hanging = { ...repairRecipe, repair: { brokenInput: "import time\ntime.sleep(30)\n" } };
  const temp = await harness({ path: process.env.PATH ?? "", recipe: hanging, responses: ["print('fixed')\n"], timeoutMs: 2_000 });
  try {
    const verified = await temp.store.verify({ runId: temp.run.id, signal: new AbortController().signal });
    const proof = verified.samples[0]!.verifications![0]!.repair!;
    assert.equal(proof.broken.outcome, "unjudged");
    assert.equal(proof.broken.reason, "timeout");
    await assert.rejects(temp.store.exportAccepted(temp.run.id), /No accepted sample passed/u);
  } finally {
    await temp.cleanup();
  }
});
