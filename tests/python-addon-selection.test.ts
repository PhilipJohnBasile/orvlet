// Python add-on selection provenance and restart gates (specs/train-and-export.md, "Selection
// provenance and restart"). Run with: pnpm exec tsx --test tests/python-addon-selection.test.ts
// Supervisors are real and share one data root across "restarts"; interpreters are the fake-trainer
// fixture, plus (when present) the real Homebrew CPython answering the real worker probe.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import test, { after } from "node:test";
import { presetHyperparameters } from "../packages/shared/src/train-and-export/index.ts";
import { createTrainingSupervisor } from "../packages/desktop/src/main/training/trainingSupervisor.ts";

const root = await mkdtemp(join(tmpdir(), "orvlet-addon-selection-"));
after(() => rm(root, { recursive: true, force: true }));
const WORKER = new URL("../packages/desktop/native/train-worker/orvlet_train.py", import.meta.url).pathname;

async function fakePython(folder: string, mode: Record<string, unknown> = {}): Promise<string> {
  await mkdir(folder, { recursive: true });
  const source = await readFile(new URL("./fixtures/fake-train-python.mjs", import.meta.url), "utf8");
  const path = join(folder, "python3");
  await writeFile(path, `#!${process.execPath}\n${source}`);
  await chmod(path, 0o755);
  await writeFile(join(folder, "fake-train-python.mode.json"), JSON.stringify(mode));
  return path;
}

function supervisorFor(dataRoot: string, workerScript = join(root, "orvlet_train.py")) {
  return createTrainingSupervisor({
    dataRoot,
    workerScript,
    converterScript: undefined,
    engineExecutable: null,
    env: process.env,
    logger: { info: () => {}, warn: () => {} },
    models: async () => [
      { id: "orvlet/base", name: "base", source: "orvlet", format: "mlx", path: join(dataRoot, "..", "base-model"), sizeBytes: 1000, kind: "chat", readiness: "", quantization: "4bit" },
    ],
    modelsDirectory: async () => join(dataRoot, "models"),
    networkEnv: async () => ({}),
    totalMemoryBytes: 64 * 1024 ** 3,
    pythonCandidates: [],
  });
}

/** Relative path → SHA-256 of every file below `directory`, skipping the named relative paths. */
async function snapshot(directory: string, skip: readonly string[] = [], base = directory): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const full = join(directory, entry.name);
    const key = relative(base, full);
    if (skip.includes(key)) continue;
    if (entry.isDirectory()) Object.assign(result, await snapshot(full, skip, base));
    else if (entry.isFile()) result[key] = createHash("sha256").update(await readFile(full)).digest("hex");
  }
  return result;
}

test("the choice survives a restart with its recorded identity and leaves every other file alone", async () => {
  const dataRoot = join(root, "restart", "data");
  const worker = join(root, "restart", "orvlet_train.py");
  await mkdir(join(root, "restart"), { recursive: true });
  await writeFile(worker, "# fake\n");
  const a = await fakePython(join(root, "restart", "pyA"));
  const b = await fakePython(join(root, "restart", "pyB"), { python: "3.13.2" });
  // Other user data the add-on must never touch: models, another environment, engine settings.
  await mkdir(join(dataRoot, "models", "demo"), { recursive: true });
  await writeFile(join(dataRoot, "models", "demo", "weights.safetensors"), "weights");
  await mkdir(join(dataRoot, "training", "python", "bin"), { recursive: true });
  await writeFile(join(dataRoot, "training", "python", "bin", "marker"), "managed environment");
  await mkdir(join(dataRoot, "engine"), { recursive: true });
  await writeFile(join(dataRoot, "engine", "settings.json"), JSON.stringify({ idleUnloadSeconds: 90 }));
  const before = await snapshot(dataRoot);

  const first = supervisorFor(dataRoot, worker);
  const chosen = await first.handle({ op: "usePython", path: a });
  assert.equal(chosen.ok, true, chosen.error);
  const provenance = chosen.state!.addon.provenance!;
  assert.equal(provenance.realPath, await realpath(a));
  assert.equal(provenance.sha256, createHash("sha256").update(await readFile(a)).digest("hex"));
  assert.equal(provenance.version, "3.14.6");
  await first.dispose();

  // Restart: a new supervisor, same data root, nothing in memory.
  const second = supervisorFor(dataRoot, worker);
  const restarted = (await second.handle({ op: "state" })).state!.addon;
  assert.equal(restarted.python, a);
  assert.equal(restarted.problem, undefined);
  assert.equal(restarted.assessment?.training.ok, true);
  assert.deepEqual(restarted.provenance, provenance);

  // Changing the selection rewrites only training/addon.json.
  const switched = await second.handle({ op: "usePython", path: b });
  assert.equal(switched.state!.addon.python, b);
  assert.equal(switched.state!.addon.provenance!.version, "3.13.2");
  const unchanged = await snapshot(dataRoot, [join("training", "addon.json")]);
  for (const [path, digest] of Object.entries(before)) assert.equal(unchanged[path], digest, `${path} must be unchanged`);
  // The job store may create its own bookkeeping file; nothing else may appear.
  assert.deepEqual(Object.keys(unchanged).filter((path) => !(path in before) && path !== join("training", "jobs.json")), []);
  await second.dispose();

  // A third process sees the new choice, and forgetting it leaves both interpreters on disk.
  const third = supervisorFor(dataRoot, worker);
  assert.equal((await third.handle({ op: "state" })).state!.addon.python, b);
  assert.equal((await third.handle({ op: "forgetPython" })).state!.addon.python, undefined);
  assert.ok((await stat(a)).isFile() && (await stat(b)).isFile());
  for (const [path, digest] of Object.entries(before)) {
    assert.equal((await snapshot(dataRoot, [join("training", "addon.json")]))[path], digest, `${path} must be unchanged after Forget`);
  }
  await third.dispose();
});

test("an interpreter replaced or removed since it was chosen is refused until chosen again", async () => {
  const dataRoot = join(root, "replace", "data");
  const worker = join(root, "replace", "orvlet_train.py");
  await mkdir(join(root, "replace"), { recursive: true });
  await writeFile(worker, "# fake\n");
  const python = await fakePython(join(root, "replace", "py"));
  await mkdir(join(root, "replace", "base-model"), { recursive: true });
  await writeFile(join(root, "replace", "base-model", "config.json"), JSON.stringify({ model_type: "qwen3", hidden_size: 1024, num_hidden_layers: 28, intermediate_size: 3072, vocab_size: 151_936, quantization: { group_size: 64, bits: 4 } }));
  await writeFile(join(root, "replace", "base-model", "model.safetensors"), "x".repeat(1000));
  const dataset = join(root, "replace", "d.jsonl");
  await writeFile(dataset, `${JSON.stringify({ messages: [{ role: "user", content: "q" }, { role: "assistant", content: "a" }] })}\n`.repeat(20));
  const first = supervisorFor(dataRoot, worker);
  assert.equal((await first.handle({ op: "usePython", path: python })).ok, true);
  await first.dispose();

  const source = await readFile(python, "utf8");
  await writeFile(python, `${source}\n// swapped binary\n`);
  const second = supervisorFor(dataRoot, worker);
  const changed = (await second.handle({ op: "state" })).state!.addon;
  assert.equal(changed.python, python, "the choice is kept, not silently dropped");
  assert.match(changed.problem ?? "", /changed since you chose it/u);
  assert.equal(changed.assessment, undefined);
  const refused = await second.handle({ op: "startTraining", model: "orvlet/base", datasetPath: dataset, name: "n", hyperparameters: presetHyperparameters("quick") });
  assert.equal(refused.ok, false);
  assert.match(refused.error ?? "", /changed since you chose it/u);

  // Choosing it again is the confirmation.
  assert.equal((await second.handle({ op: "usePython", path: python })).state!.addon.problem, undefined);

  // Identical bytes after a touch are the same interpreter.
  await writeFile(python, await readFile(python));
  assert.equal((await second.handle({ op: "state" })).state!.addon.problem, undefined);

  await rm(python);
  const missing = (await second.handle({ op: "state" })).state!.addon;
  assert.match(missing.problem ?? "", /is missing/u);
  assert.equal(missing.python, python);
  await second.dispose();
});

test("a same-size swap with its modification time restored is still detected", async () => {
  const dataRoot = join(root, "swap", "data");
  const worker = join(root, "swap", "orvlet_train.py");
  await mkdir(join(root, "swap"), { recursive: true });
  await writeFile(worker, "# fake\n");
  const python = await fakePython(join(root, "swap", "py"));
  // A whole-second mtime so restoring it is exact.
  await utimes(python, 1_700_000_000, 1_700_000_000);
  const supervisor = supervisorFor(dataRoot, worker);
  assert.equal((await supervisor.handle({ op: "usePython", path: python })).ok, true);
  const original = await readFile(python, "utf8");
  const before = await stat(python);
  // Same length, different bytes, mtime put back: only the inode's status-change time can tell.
  const swapped = original.replace("A stand-in", "A stand-IN");
  assert.equal(swapped.length, original.length);
  assert.notEqual(swapped, original);
  await writeFile(python, swapped);
  await utimes(python, 1_700_000_000, 1_700_000_000);
  assert.equal((await stat(python)).mtimeMs, before.mtimeMs);
  assert.equal((await stat(python)).size, before.size);
  assert.match((await supervisor.handle({ op: "state" })).state!.addon.problem ?? "", /changed since you chose it/u);
  await supervisor.dispose();
});

test("every training start re-hashes the interpreter even when its stat fields match the record", async () => {
  const dataRoot = join(root, "strict", "data");
  const worker = join(root, "strict", "orvlet_train.py");
  await mkdir(join(root, "strict", "base-model"), { recursive: true });
  await writeFile(worker, "# fake\n");
  await writeFile(join(root, "strict", "base-model", "config.json"), JSON.stringify({ model_type: "qwen3", hidden_size: 1024, num_hidden_layers: 28, intermediate_size: 3072, vocab_size: 151_936, quantization: { group_size: 64, bits: 4 } }));
  await writeFile(join(root, "strict", "base-model", "model.safetensors"), "x".repeat(1000));
  const dataset = join(root, "strict", "d.jsonl");
  await writeFile(dataset, `${JSON.stringify({ messages: [{ role: "user", content: "q" }, { role: "assistant", content: "a" }] })}\n`.repeat(20));
  const python = await fakePython(join(root, "strict", "py"));
  const supervisor = supervisorFor(dataRoot, worker);
  assert.equal((await supervisor.handle({ op: "usePython", path: python })).ok, true);
  // Forge a record whose stat fields all match but whose digest does not (what a stat-only check
  // could never notice): state reads take the fast path, a start must hash and refuse.
  const file = join(dataRoot, "training", "addon.json");
  const saved = JSON.parse(await readFile(file, "utf8"));
  saved.provenance.sha256 = "0".repeat(64);
  await writeFile(file, JSON.stringify(saved));
  assert.equal((await supervisor.handle({ op: "state" })).state!.addon.problem, undefined, "state reads use the stat fast path");
  const refused = await supervisor.handle({ op: "startTraining", model: "orvlet/base", datasetPath: dataset, name: "n", hyperparameters: presetHyperparameters("quick") });
  assert.equal(refused.ok, false);
  assert.match(refused.error ?? "", /changed since you chose it/u);
  await supervisor.dispose();
});

test("a choice saved by an older build keeps working and gets its record on the next successful probe", async () => {
  const dataRoot = join(root, "legacy", "data");
  const worker = join(root, "legacy", "orvlet_train.py");
  await mkdir(join(root, "legacy"), { recursive: true });
  await mkdir(join(dataRoot, "training"), { recursive: true });
  await writeFile(worker, "# fake\n");
  const python = await fakePython(join(root, "legacy", "py"));
  await writeFile(join(dataRoot, "training", "addon.json"), JSON.stringify({ python, managed: false }));
  const supervisor = supervisorFor(dataRoot, worker);
  const addon = (await supervisor.handle({ op: "state" })).state!.addon;
  assert.equal(addon.problem, undefined);
  assert.equal(addon.assessment?.training.ok, true);
  assert.equal(addon.provenance?.sha256, createHash("sha256").update(await readFile(python)).digest("hex"));
  const saved = JSON.parse(await readFile(join(dataRoot, "training", "addon.json"), "utf8"));
  assert.equal(saved.python, python);
  assert.equal(saved.managed, false);
  assert.equal(saved.provenance.realPath, await realpath(python));
  assert.equal(typeof saved.provenance.ino, "number");
  assert.equal(typeof saved.provenance.ctimeMs, "number");
  await supervisor.dispose();

  // A probe that fails records nothing.
  const broken = join(root, "legacy", "not-python");
  await writeFile(broken, "#!/bin/sh\nexit 3\n");
  await chmod(broken, 0o755);
  await writeFile(join(dataRoot, "training", "addon.json"), JSON.stringify({ python: broken, managed: false }));
  const again = supervisorFor(dataRoot, worker);
  const failed = (await again.handle({ op: "state" })).state!.addon;
  assert.ok(failed.problem);
  assert.equal(failed.provenance, undefined);
  assert.equal(JSON.parse(await readFile(join(dataRoot, "training", "addon.json"), "utf8")).provenance, undefined);
  await again.dispose();
});

const REAL = "/opt/homebrew/bin/python3.12";
test("a real CPython answers the real worker probe and its physical identity is recorded", async (t) => {
  try {
    await stat(REAL);
  } catch {
    t.skip(`${REAL} is not installed`);
    return;
  }
  const dataRoot = join(root, "real", "data");
  const first = supervisorFor(dataRoot, WORKER);
  const chosen = await first.handle({ op: "usePython", path: REAL });
  assert.equal(chosen.ok, true, chosen.error);
  const view = chosen.state!.addon;
  const physical = await realpath(REAL);
  assert.equal(view.provenance!.realPath, physical);
  assert.notEqual(physical, REAL, "the Homebrew link resolves to the versioned binary");
  assert.equal(view.provenance!.sha256, createHash("sha256").update(await readFile(physical)).digest("hex"));
  const reported = execFileSync(REAL, ["--version"], { encoding: "utf8" }).trim();
  assert.equal(reported, `Python ${view.provenance!.version}`);
  await first.dispose();
  const second = supervisorFor(dataRoot, WORKER);
  const again = (await second.handle({ op: "state" })).state!.addon;
  assert.equal(again.python, REAL);
  assert.equal(again.problem, undefined);
  assert.deepEqual(again.provenance, view.provenance);
  await second.dispose();
});
