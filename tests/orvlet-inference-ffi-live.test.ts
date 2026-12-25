// Row 1220 live acceptance (specs/orvlet-engine-ffi-v153-row1220.md): the in-process inference library
// built from this checkout, staged as the SDK the production build ships, then used by a standalone C
// client compiled here and by the Node, Python and Rust bindings, each against Qwen3-0.6B (MLX) already
// in the Hugging Face cache. Skipped without the release library build, a toolchain or the model.
// Run: pnpm exec tsx --test tests/orvlet-inference-ffi-live.test.ts
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { buildInferenceSdk, INFERENCE_LIBRARY } from "../packages/desktop/native/orvlet-inference-ffi/build-sdk.v153Row1220.mjs";
import { QWEN3_MLX, liveModelHome, modelOnDisk } from "./support/engineLiveHarness.ts";

const binDir = process.env.ORVLET_INFERENCE_BIN_DIR ?? join(process.cwd(), "packages/desktop/native/orvlet-engine/.build/out/Products/Release");
const library = join(binDir, INFERENCE_LIBRARY);
const skip = !existsSync(library) ? "no release libOrvletInferenceFFI.dylib" : !modelOnDisk(QWEN3_MLX) ? "no Qwen3 model" : false;

function run(command: string, args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {}) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(command, args, { cwd: options.cwd, env: { ...process.env, ...options.env }, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
    const timer = setTimeout(() => child.kill("SIGKILL"), options.timeoutMs ?? 600_000);
    child.on("error", reject);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

const pythonReporter = join(dirname(fileURLToPath(import.meta.url)), "support", "python_unittest_report.py");
type PythonReport = { testsRun: number; successful: boolean; outcomes: Record<string, string> };

// Per-test outcomes come from a JSON report, not from unittest's verbose text: stderr also carries the
// engine's diagnostics and asyncio debug-mode slow-callback warnings, which split a "name ... ok" line.
async function runPythonTests(cwd: string, modules: string[], env: NodeJS.ProcessEnv = {}) {
  const reportPath = join(cwd, "unittest-report.json");
  const result = await run("python3", [pythonReporter, reportPath, ...modules], { cwd, env });
  const report = existsSync(reportPath) ? (JSON.parse(await readFile(reportPath, "utf8")) as PythonReport) : undefined;
  return { ...result, report };
}

const pythonAvailable = (await run("python3", ["-c", "import sys; sys.exit(0 if sys.version_info >= (3, 11) else 1)"]).catch(() => ({ code: 1 }))).code === 0;

test("the Python result check survives asyncio slow-callback warnings between a test name and its result", { skip: pythonAvailable ? false : "no python3 >= 3.11" }, async () => {
  const scratch = await mkdtemp("/tmp/orvlet-ffi-pyreport-");
  try {
    // IsolatedAsyncioTestCase runs its loop in debug mode, so a synchronous step longer than 0.1 s
    // before the first await (the live test's Engine() dlopen and create) logs "Executing <Task ...>".
    await writeFile(join(scratch, "slow_start.py"), [
      "import asyncio, time, unittest",
      "class SlowStart(unittest.IsolatedAsyncioTestCase):",
      "    async def test_synchronous_start_then_await(self):",
      "        time.sleep(0.2)",
      "        await asyncio.sleep(0)",
      "    async def test_failure_is_reported(self):",
      "        self.fail('expected')",
      "",
    ].join("\n"));
    const result = await runPythonTests(scratch, ["slow_start"]);
    assert.match(result.stderr, /test_synchronous_start_then_await[^\n]*\.\.\. [^\n]*Executing <Task/u, "the warning interleaves with the verbose line");
    assert.deepEqual(result.report?.outcomes, {
      "slow_start.SlowStart.test_failure_is_reported": "failure",
      "slow_start.SlowStart.test_synchronous_start_then_await": "success",
    });
    assert.equal(result.report?.successful, false);
    assert.notEqual(result.code, 0);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});

test("an external C client and every binding load, query, cancel and release a local model in process", { skip }, async (t) => {
  const scratch = await mkdtemp("/tmp/orvlet-ffi-live-");
  const { home, dispose } = await liveModelHome([QWEN3_MLX]);
  try {
    // The SDK exactly as the production build stages it.
    const sdk = await buildInferenceSdk({ binDir, outputDir: scratch, log: () => {} });
    const stagedLibrary = join(sdk, "lib", INFERENCE_LIBRARY);
    assert.ok(existsSync(join(sdk, "lib", "mlx.metallib")), "MLX's Metal library is staged beside the library");

    await t.test("standalone C client", async () => {
      const example = join(scratch, "orvlet_inference_example");
      const compile = await run("/usr/bin/clang", ["-std=c11", "-O1", "-Wall", "-Wextra", "-Werror", "-I", join(sdk, "include"),
        join(sdk, "examples", "c", "orvlet_inference_example.c"), "-o", example]);
      assert.equal(compile.code, 0, compile.stderr);
      const result = await run(example, [stagedLibrary, home, QWEN3_MLX]);
      const lines = result.stdout.split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
      const failed = lines.filter((line) => line.check && line.ok !== true);
      assert.deepEqual(failed, [], result.stderr);
      const summary = lines.find((line) => line.summary === true);
      assert.equal(summary?.ok, true, result.stdout);
      assert.equal(result.code, 0);
      assert.ok(Number(summary?.checks) >= 30);
      console.log(`[1220] C client: ${summary?.checks} checks passed; footprint MiB ${JSON.stringify(summary?.footprintMiB)}`);
    });

    await t.test("Node.js binding", async () => {
      const binding = (await import(pathToFileURL(join(sdk, "typescript", "index.js")).href)) as typeof import("../packages/desktop/native/orvlet-inference-ffi/typescript/index.ts");
      const engine = await binding.Engine.create(stagedLibrary, { homeDirectory: home, idleUnloadSeconds: 0, promptReuse: false });
      const model = (await engine.models(true)).find((entry) => entry.id.startsWith(QWEN3_MLX))!.id;
      await engine.load(model);
      const quick = [{ role: "user" as const, content: "Reply with the single word: ready" }];
      const answer = await engine.complete({ model, messages: quick, maxTokens: 16, temperature: 0 });
      assert.ok(answer.text.length > 0 && answer.outputTokens >= 1 && answer.outputTokens <= 16);
      const started = Date.now();
      await assert.rejects(
        engine.complete({ model, messages: [{ role: "user", content: "Count from 1 to 3000, one number per line." }], maxTokens: 6000, temperature: 0 },
          { signal: AbortSignal.timeout(150) }),
        (error: unknown) => error instanceof binding.InferenceError && error.code === "cancelled",
      );
      assert.ok((await engine.complete({ model, messages: quick, maxTokens: 16, temperature: 0 })).text.length > 0);
      assert.ok(Date.now() - started < 10_000, "the abort stopped the generation");
      await engine.close();
      assert.equal(engine.liveHandles(), 0);
      await assert.rejects(engine.models(), (error: unknown) => error instanceof binding.InferenceError && error.code === "closed");
      console.log(`[1220] Node binding: ${JSON.stringify(answer.text)}, abort and close in ${Date.now() - started} ms`);
    });

    await t.test("Python binding", async () => {
      const tests = join(scratch, "python-tests");
      await cp(join(process.cwd(), "packages/desktop/native/orvlet-inference-ffi/python/tests"), tests, { recursive: true });
      const module = "test_orvlet_inference_v153_row1220";
      const result = await runPythonTests(tests, [module], {
        PYTHONPATH: join(sdk, "python"), ORVLET_INFERENCE_LIBRARY: stagedLibrary, ORVLET_ENGINE_TEST_MODEL_HOME: home,
      });
      assert.equal(result.code, 0, result.stderr);
      const outcomes = result.report?.outcomes ?? {};
      assert.equal(outcomes[`${module}.LiveModelTests.test_real_model_loads_completes_cancels_and_closes`], "success", result.stderr);
      assert.equal(outcomes[`${module}.LiveModelTests.test_abi_mismatch_is_refused`], "success", result.stderr);
      assert.deepEqual(Object.entries(outcomes).filter(([, outcome]) => outcome !== "success"), [], "every Python case ran and passed");
      assert.equal(result.report?.testsRun, Object.keys(outcomes).length);
      console.log(`[1220] Python binding: ${result.stdout.trim()}`);
    });

    await t.test("Rust binding", async () => {
      const crate = join(sdk, "rust", "orvlet-inference-ffi");
      const result = await run("cargo", ["test", "--offline", "--test", "live", "--", "--nocapture"], {
        cwd: crate,
        env: { CARGO_TARGET_DIR: join(scratch, "cargo-target"), ORVLET_INFERENCE_LIBRARY: stagedLibrary, ORVLET_ENGINE_TEST_MODEL_HOME: home },
      });
      assert.equal(result.code, 0, `${result.stdout}\n${result.stderr}`);
      assert.match(result.stdout, /rust binding: /u);
      assert.match(result.stdout, /test result: ok\. 1 passed/u);
      console.log(`[1220] ${result.stdout.split("\n").find((line) => line.startsWith("rust binding:"))}`);
    });
  } finally {
    await dispose();
    await rm(scratch, { recursive: true, force: true });
  }
});
